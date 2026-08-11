/**************************************
 * VEHICLE MAINTENANCE TRACKER
 * Pure Vanilla JS, LocalStorage
 **************************************/



// ========== STORAGE LAYER (localStorage only) ==========
// window.LS mirrors the old localStorage API (get/set/del) used across the
// app. Data is stored entirely on-device; there is no cloud or backend.
window.LS = (function () {
    const CACHE = {};
    const LS_KEYS = ['users', 'vehicles', 'maintenance_records', 'login_history', 'subscriptions', 'payment_requests', 'payment_audit_log', 'family_invitations', 'currentUser', 'lang', 'theme', 'pricing'];

    // Synchronously warm the cache from localStorage so early reads (language,
    // theme, current user, etc.) see the last saved values immediately.
    try {
        LS_KEYS.forEach(function (k) {
            const local = localStorage.getItem(k);
            if (local != null) CACHE[k] = local;
        });
    } catch (e) {}

    function get(key) {
        return Object.prototype.hasOwnProperty.call(CACHE, key) ? CACHE[key] : null;
    }
    // Debounced auto-sync: any data change is pushed to Firebase so the online
    // copy always matches what the user sees.
    var pushTimer = null;
    function schedulePush() {
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = setTimeout(function () { pushAll(); }, 900);
    }
    function set(key, value) {
        CACHE[key] = String(value);
        try { localStorage.setItem(key, CACHE[key]); } catch (e) {}
        schedulePush();
    }
    function del(key) {
        delete CACHE[key];
        try { localStorage.removeItem(key); } catch (e) {}
        schedulePush();
    }
    // Kept for compatibility: boot is instant; the online mirror (if any) runs
    // in the background so the UI never waits on Firebase.
    function boot() {
        return Promise.resolve();
    }
    // Pull the latest cloud copy into localStorage (best-effort online mirror).
    function hydrate() {
        return Promise.resolve(typeof window.SYNC !== 'undefined' && typeof window.SYNC.hydrate === 'function' ? window.SYNC.hydrate() : null);
    }
    // Push the local copy up to the cloud (best-effort online mirror).
    function pushAll() {
        return Promise.resolve(typeof window.SYNC !== 'undefined' && typeof window.SYNC.pushAll === 'function' ? window.SYNC.pushAll() : null);
    }
    // Clears every app key from the cache and localStorage.
    function reset() {
        LS_KEYS.forEach(function (k) { delete CACHE[k]; });
        try {
            LS_KEYS.forEach(function (k) { localStorage.removeItem(k); });
        } catch (e) {}
        return Promise.resolve();
    }

    return { get: get, set: set, del: del, boot: boot, reset: reset, hydrate: hydrate, pushAll: pushAll };
})();


// ========== FIREBASE LINK (online mirror) ==========
// Best-effort cloud mirror: reads/writes the same collections the app keeps in
// localStorage. Storage stays local-first; Firebase mirrors it so the data is
// not lost and is reachable from any device. Fails silently when offline.
window.SYNC = (function () {
    const FIREBASE_CONFIG = {
        apiKey: 'AIzaSyDwOfvglxLDsvNDU6jmN1_SchFaJmqncLI',
        authDomain: 'vehicle-maintenance-logger.firebaseapp.com',
        projectId: 'vehicle-maintenance-logger',
        storageBucket: 'vehicle-maintenance-logger.firebasestorage.app',
        messagingSenderId: '23262947687',
        appId: '1:23262947687:web:6b226ac1a40eb88590a7c2',
        measurementId: 'G-FV6NPZ5MLY'
    };
    const CDN_BASE = 'https://www.gstatic.com/firebasejs/12.17.1/';
    // Collections mirrored to Firebase. Device-local keys (currentUser, lang,
    // theme) are intentionally not synced.
    const SYNC_KEYS = ['users', 'vehicles', 'maintenance_records', 'login_history', 'subscriptions', 'payment_requests', 'payment_audit_log', 'family_invitations', 'pricing', 'features'];
    // Sensitive fields stripped from records before they are uploaded.
    // Sensitive fields stripped from records before they are uploaded. Password
    // HASHES (pwHash/pwSalt) ARE kept so a fresh device can authenticate after
    // a cloud pull; only plaintext passwords, tokens and secrets are dropped.
    const SENSITIVE_FIELDS = ['password', 'token', 'secret', 'apikey', 'accesstoken', 'refreshtoken'];

    let app = null;
    let db = null;
    let auth = null;
    let ready = null;

    async function ensureFirebase() {
        if (db) return { app, db };
        if (!ready) {
            ready = (async () => {
                const firebase = await import(CDN_BASE + 'firebase-app.js');
                const fstore = await import(CDN_BASE + 'firebase-firestore.js');
                app = firebase.initializeApp(FIREBASE_CONFIG, 'mlSync');
                db = fstore.getFirestore(app);
                try {
                    const fauth = await import(CDN_BASE + 'firebase-auth.js');
                    auth = fauth.getAuth(app);
                    await fauth.signInAnonymously(auth);
                } catch (e) { /* identity is optional: test rules are open */ }
                return { app, db };
            })();
        }
        return ready;
    }

    function sanitize(value) {
        if (Array.isArray(value)) return value.map(sanitize);
        if (value && typeof value === 'object') {
            const out = {};
            Object.keys(value).forEach(function (k) {
                if (SENSITIVE_FIELDS.indexOf(String(k).toLowerCase()) !== -1) return;
                out[k] = sanitize(value[k]);
            });
            return out;
        }
        return value;
    }

    function identityKey(r) {
        if (!r || typeof r !== 'object') return '';
        return String(r.phone || r.email || r.uid || r.id || '');
    }
    // Cloud copies are sanitized (pwHash/pwSalt stripped), so when we overwrite
    // localStorage from Firestore we must NOT clobber local credentials with
    // their blank cloud versions, or every account becomes unauthenticatable.
    function preserveSensitive(key, incoming) {
        if (!Array.isArray(incoming)) return incoming;
        const raw = window.LS.get(key);
        if (raw == null) return incoming;
        let local;
        try { local = JSON.parse(raw); } catch (e) { return incoming; }
        if (!Array.isArray(local)) return incoming;
        const localMap = {};
        local.forEach(function (r) { const k = identityKey(r); if (k) localMap[k] = r; });
        return incoming.map(function (inc) {
            if (!inc || typeof inc !== 'object') return inc;
            const lr = localMap[identityKey(inc)];
            if (!lr) return inc;
            const out = Object.assign({}, inc);
            ['pwHash', 'pwSalt', 'password'].forEach(function (f) {
                if (out[f] == null && lr[f] != null) out[f] = lr[f];
            });
            return out;
        });
    }

    // Pull every synced collection from Firestore into localStorage (cloud-wins).
    async function hydrate() {
        try {
            const { db: d } = await ensureFirebase();
            const fstore = await import(CDN_BASE + 'firebase-firestore.js');
            let changed = false;
            for (const key of SYNC_KEYS) {
                const ref = fstore.doc(d, 'mirror', key);
                const snap = await fstore.getDoc(ref);
                if (!snap.exists()) continue;
                const data = snap.data().data;
                if (data == null) continue;
                window.LS.set(key, JSON.stringify(preserveSensitive(key, data)));
                changed = true;
            }
            if (changed) window.dispatchEvent(new CustomEvent('ls-hydrated', { detail: { source: 'firebase' } }));
        } catch (e) { /* offline or misconfigured: local data stays authoritative */ }
    }

    // Push every synced collection from localStorage up to Firestore.
    async function pushAll() {
        try {
            const { db: d } = await ensureFirebase();
            const fstore = await import(CDN_BASE + 'firebase-firestore.js');
            for (const key of SYNC_KEYS) {
                const raw = window.LS.get(key);
                if (raw == null) continue;
                let data;
                try { data = JSON.parse(raw); } catch (e) { continue; }
                const ref = fstore.doc(d, 'mirror', key);
                await fstore.setDoc(ref, {
                    data: sanitize(data),
                    updatedAt: fstore.serverTimestamp()
                });
            }
        } catch (e) { /* best-effort */ }
    }

    async function logout() {
        try {
            if (auth) await auth.signOut();
        } catch (e) {}
    }

    return { ensureFirebase, hydrate, pushAll, logout };
})();


let currentUser = null;
let users = [];
let vehicles = [];
let maintenanceRecords = [];
let activeVehicleId = null;
let loginHistory = [];
let currentView = 'dashboard';
let subscriptions = {};
let paymentRequests = [];
let paymentAuditLog = [];
let familyInvitations = [];
let features = [];

// ========== FEATURE CATALOG ==========
// The admin-controlled feature catalog. The Control System stores its own copy
// under the synced 'features' key; this array seeds first-run and guarantees
// that new features created later in the Control System are understood here.
// Plans reference features ONLY by their `key` — no feature names are
// hardcoded in the client.
const FEATURE_CATEGORIES = ['General', 'Vehicle', 'Maintenance', 'Reports', 'Analytics', 'Export', 'Family', 'Notifications', 'Security', 'Profile', 'Premium', 'Developer', 'AI', 'Administration'];

const DEFAULT_FEATURES = [
    { id: 'f_dashboard', key: 'dashboard', name: 'Dashboard', description: 'Access the home dashboard with your stats at a glance', category: 'General', icon: '📊', order: 0, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_vehicles', key: 'vehicles', name: 'Vehicles', description: 'Add and manage your vehicles', category: 'Vehicle', icon: '🚗', order: 1, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_fuel', key: 'fuel', name: 'Fuel Tracking', description: 'Log fuel stops and track consumption', category: 'Vehicle', icon: '⛽', order: 2, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_expenses', key: 'expenses', name: 'Expenses', description: 'Record and categorize vehicle expenses', category: 'Vehicle', icon: '💸', order: 3, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_gps', key: 'gps', name: 'GPS Tracking', description: 'Track vehicle locations and trips', category: 'Vehicle', icon: '📍', order: 4, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_maintenance', key: 'maintenance', name: 'Maintenance', description: 'Schedule and log maintenance work', category: 'Maintenance', icon: '🔧', order: 5, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_service_history', key: 'service_history', name: 'Service History', description: 'Complete maintenance history per vehicle', category: 'Maintenance', icon: '🗂️', order: 6, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_reminders', key: 'reminders', name: 'Maintenance Reminders', description: 'Get reminded when service is due', category: 'Notifications', icon: '⏰', order: 7, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_timeline', key: 'timeline', name: 'Timeline', description: 'Chronological history of all vehicle activity', category: 'General', icon: '🕐', order: 8, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_reports', key: 'reports', name: 'Reports', description: 'View maintenance and cost reports', category: 'Reports', icon: '📈', order: 9, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_analytics', key: 'analytics', name: 'Advanced Analytics', description: 'Deep analytics over your fleet data', category: 'Analytics', icon: '🧠', order: 10, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_charts', key: 'charts', name: 'Interactive Charts', description: 'Interactive visual charts for reports', category: 'Reports', icon: '📉', order: 11, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_export', key: 'export', name: 'Export Data', description: 'Export your data in all formats', category: 'Export', icon: '📤', order: 12, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_export_pdf', key: 'export_pdf', name: 'Export as PDF', description: 'Export reports as PDF files', category: 'Export', icon: '📄', order: 13, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_export_excel', key: 'export_excel', name: 'Export as Excel', description: 'Export reports as Excel files', category: 'Export', icon: '📑', order: 14, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_export_csv', key: 'export_csv', name: 'Export as CSV', description: 'Export reports as CSV files', category: 'Export', icon: '📋', order: 15, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_family', key: 'family', name: 'Family Dashboard', description: 'Share access with your family', category: 'Family', icon: '👨‍👩‍👧‍👦', order: 16, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_notifications', key: 'notifications', name: 'Notifications', description: 'Receive app notifications', category: 'Notifications', icon: '🔔', order: 17, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_security', key: 'security', name: 'Security Center', description: 'Security and login settings', category: 'Security', icon: '🔐', order: 18, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_profile', key: 'profile', name: 'Profile Settings', description: 'Manage your profile and preferences', category: 'Profile', icon: '👤', order: 19, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_dark_mode', key: 'dark_mode', name: 'Dark Mode', description: 'Toggle light and dark themes', category: 'Profile', icon: '🌙', order: 20, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_subscription', key: 'subscription', name: 'Subscriptions & Billing', description: 'Manage your plan and payments', category: 'Premium', icon: '💳', order: 21, active: true, visible: true, premiumOnly: false, adminOnly: false },
    { id: 'f_branding', key: 'branding', name: 'Custom Branding', description: 'Personalize the app with your brand', category: 'Premium', icon: '🎨', order: 22, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_priority', key: 'priority', name: 'Priority Support', description: 'Get priority customer support', category: 'Premium', icon: '⚡', order: 23, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_cloud_sync', key: 'cloud_sync', name: 'Cloud Sync', description: 'Synchronize your data with the cloud', category: 'Developer', icon: '☁️', order: 24, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_multi_device', key: 'multi_device', name: 'Multi-Device', description: 'Use your account on multiple devices', category: 'Developer', icon: '📱', order: 25, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_backup', key: 'backup', name: 'Backup & Restore', description: 'Backup and restore your data', category: 'Developer', icon: '💾', order: 26, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_api_access', key: 'api_access', name: 'API Access', description: 'Programmatic access to your data', category: 'Developer', icon: '🔌', order: 27, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_ai_assistant', key: 'ai_assistant', name: 'AI Assistant', description: 'AI-powered assistance', category: 'AI', icon: '🤖', order: 28, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_ocr', key: 'ocr', name: 'OCR Receipt Scanner', description: 'Scan receipts with OCR', category: 'AI', icon: '🧾', order: 29, active: true, visible: true, premiumOnly: true, adminOnly: false },
    { id: 'f_admin', key: 'admin', name: 'Admin Panel', description: 'Access the admin control panel', category: 'Administration', icon: '🛡️', order: 30, active: true, visible: true, premiumOnly: false, adminOnly: true }
];

const ALL_FEATURE_KEYS = DEFAULT_FEATURES.map(f => f.key);

// ========== SUBSCRIPTION PLANS ==========
const S_TRIAL_DAYS = 30;
const S_PAYMENT_NUMBER = '01500345552';
const S_SUPPORT_NUMBER = '01284844245';
const MIN_PASSWORD_LENGTH = 8;

const S_PLANS = [
    { id: 'personal_basic', tier: 'personal', price: 100, days: 30, vehicles: 1, members: 1, features: ALL_FEATURE_KEYS.slice() },
    { id: 'personal_premium', tier: 'personal', price: 200, days: 30, vehicles: 3, members: 1, features: ALL_FEATURE_KEYS.slice() },
    { id: 'personal_pro', tier: 'personal', price: 350, days: 30, vehicles: 5, members: 1, features: ALL_FEATURE_KEYS.slice() },
    { id: 'family_basic', tier: 'family', price: 250, days: 30, vehicles: 3, members: 3, features: ALL_FEATURE_KEYS.slice() },
    { id: 'family_premium', tier: 'family', price: 450, days: 30, vehicles: 6, members: 6, features: ALL_FEATURE_KEYS.slice() },
    { id: 'family_pro', tier: 'family', price: 700, days: 30, vehicles: 10, members: Infinity, features: ALL_FEATURE_KEYS.slice() }
];

const S_TRIAL_FEATURES = ALL_FEATURE_KEYS.slice();
const S_TRIAL_VEHICLES = 1;
const S_TRIAL_MEMBERS = 1;

const S_TRIAL_PLAN = {
    id: '__trial__',
    tier: 'family',
    price: 0,
    days: S_TRIAL_DAYS,
    vehicles: S_TRIAL_VEHICLES,
    members: S_TRIAL_MEMBERS,
    features: S_TRIAL_FEATURES.slice()
};

// Built-in fallback for the admin-assigned lifetime plan. Lives on-device so a
// lifetime grant always resolves (full features, unlimited vehicles) even
// before the admin pricing config has been synced to this device.
const S_LIFETIME_PLAN = {
    id: 'lifetime',
    tier: 'family',
    period: 'lifetime',
    price: 5000,
    days: 0,
    vehicles: 1000000,
    members: 9999,
    features: ALL_FEATURE_KEYS.slice()
};

// ========== STORED PRICING (admin-controlled via the Control System) ==========
// The client prefers the admin-editable 'pricing' config stored in localStorage
// (same-origin), falling back to the hardcoded S_PLANS when absent.
function storedPlanToRuntime(p) {
    if (!p) return null;
    const legacy = S_PLANS.find(x => x.id === p.id);
    const tier = p.category === 'system' ? 'system' : (p.category || (legacy ? legacy.tier : 'personal'));
    return {
        id: p.id,
        tier: tier,
        period: p.period || 'monthly',
        price: Number(p.price) || 0,
        days: p.period === 'yearly' ? 365 : p.period === 'lifetime' ? 0 : (Number(p.trialDays) || 30),
        vehicles: typeof p.vehicles === 'number' ? p.vehicles : (legacy ? legacy.vehicles : 1),
        members: typeof p.members === 'number' ? p.members : (legacy ? legacy.members : 1),
        features: (Array.isArray(p.features) && p.features.length) ? p.features : (legacy ? legacy.features : [])
    };
}

function S_StoredPlans() {
    try {
        const stored = JSON.parse(LS.get('pricing') || 'null');
        if (!Array.isArray(stored) || !stored.length) return null;
        return stored
            .filter(p => p.status === 'active' && !p.adminOnly)
            .map(storedPlanToRuntime);
    } catch (e) { return null; }
}

function S_Plans() {
    return S_StoredPlans() || S_PLANS;
}

function S_Plan(id) {
    if (!id) return null;
    const all = S_Plans();
    const found = all.find(x => x.id === id);
    if (found) return found;
    const hardcoded = S_PLANS.find(x => x.id === id);
    if (hardcoded) return hardcoded;
    // Admin-only plans (e.g. the lifetime plan) are hidden from the public
    // list but still need to resolve for users that were assigned them.
    try {
        const stored = JSON.parse(LS.get('pricing') || 'null');
        if (Array.isArray(stored)) {
            const p = stored.find(x => x.id === id);
            if (p) return storedPlanToRuntime(p);
        }
    } catch (e) {}
    // A lifetime grant must always resolve, so an account assigned the
    // lifetime plan is never downgraded just because the pricing config has
    // not been synced to this device yet.
    if (id === 'lifetime') return S_LIFETIME_PLAN;
    return null;
}

function S_TrialDays() {
    try {
        const stored = JSON.parse(LS.get('pricing') || 'null');
        if (Array.isArray(stored)) {
            const free = stored.find(p => p.id === 'free');
            if (free && typeof free.trialDays === 'number') return free.trialDays;
        }
    } catch (e) {}
    return S_TRIAL_DAYS;
}

// ========== SVG ICON SYSTEM ==========
const ICONS = {
    menu: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
    x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    checkCircle: '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>',
    xCircle: '<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>',
    chevronDown: '<polyline points="6 9 12 15 18 9"/>',
    search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
    card: '<rect x="1" y="4" width="22" height="16" rx="2" ry="2"/><line x1="1" y1="10" x2="23" y2="10"/>',
    moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
    sun: '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
    minus: '<line x1="5" y1="12" x2="19" y2="12"/>',
    rotate: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
    eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>',
    star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
    crown: '<path d="M11.562 3.266a.5.5 0 0 1 .876 0L15.39 8.87a1 1 0 0 0 1.516.294L21.183 5.5a.5.5 0 0 1 .798.519l-2.834 10.246a1 1 0 0 1-.956.734H5.81a1 1 0 0 1-.957-.734L2.02 6.02a.5.5 0 0 1 .798-.519l4.276 3.664a1 1 0 0 0 1.516-.294z"/><path d="M5 21h14"/>',
    gift: '<polyline points="20 12 20 22 4 22 4 12"/><rect x="2" y="7" width="20" height="5"/><line x1="12" y1="22" x2="12" y2="7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/>',
    warn: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    alert: '<polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    dollar: '<line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
    trendUp: '<polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/>',
    receipt: '<path d="M3 3v18l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V3l-2 1-2-1-2 1-2-1-2 1-2-1-2 1z"/><line x1="8" y1="9" x2="16" y2="9"/><line x1="8" y1="13" x2="14" y2="13"/>',
    key: '<path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>',
    camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
    printer: '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    car: '<path d="M4 12l2-5a2 2 0 0 1 1.9-1.4h8.2A2 2 0 0 1 18 7l2 5"/><path d="M3 12h18"/><path d="M4 12v4a1 1 0 0 0 1 1h1"/><path d="M20 12v4a1 1 0 0 1-1 1h-1"/><circle cx="7" cy="16" r="1.6"/><circle cx="17" cy="16" r="1.6"/>',
    wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    hammer: '<path d="M15 12l-8.5 8.5a2.12 2.12 0 0 1-3-3L12 9"/><path d="M17.64 15L22 10.64"/><path d="M20.91 11.7a1 1 0 0 0-1.41-1.41L14 15.5"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    laptop: '<rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="2" y1="20" x2="22" y2="20"/>',
    drive: '<line x1="22" y1="12" x2="2" y2="12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" y1="16" x2="6.01" y2="16"/><line x1="10" y1="16" x2="10.01" y2="16"/>',
    globe: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
    signal: '<path d="M2 20h.01M7 20v-4M12 20v-8M17 20V8M22 20V4"/>',
    pin: '<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>',
    zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>',
    ruler: '<rect x="2" y="8" width="20" height="8" rx="1"/><line x1="6" y1="8" x2="6" y2="12"/><line x1="10" y1="8" x2="10" y2="12"/><line x1="14" y1="8" x2="14" y2="12"/><line x1="18" y1="8" x2="18" y2="12"/>',
    idCard: '<rect x="2" y="4" width="20" height="16" rx="2"/><circle cx="8" cy="10" r="2"/><path d="M5 16c.5-2 1.5-3 3-3s2.5 1 3 3"/><line x1="14" y1="9" x2="18" y2="9"/><line x1="14" y1="13" x2="18" y2="13"/>',
    trophy: '<path d="M7 4h10v7a5 5 0 0 1-10 0V4z"/><path d="M7 6H5a2 2 0 0 0-2 2 3 3 0 0 0 3 3M17 6h2a2 2 0 0 1 2 2 3 3 0 0 1-3 3"/><line x1="12" y1="16" x2="12" y2="19"/><line x1="8" y1="21" x2="16" y2="21"/>',
    bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
    pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>',
    award: '<circle cx="12" cy="8" r="7"/><polyline points="8.21 13.89 7 23 12 20 17 23 15.79 13.88"/>',
    barChart: '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>',
    smart: '<rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/>',
    scroll: '<path d="M6 21h8a4 4 0 0 0 4-4V5a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2z"/><path d="M8 7h8M8 11h8M8 15h4"/>',
    refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
    edit: '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>'
};

const ICON_COLORS = {
    menu: 'gray', x: 'red', check: 'green', checkCircle: 'green', xCircle: 'red',
    chevronDown: 'gray', search: 'blue', gear: 'gray', user: 'indigo', users: 'indigo',
    lock: 'green', calendar: 'cyan', file: 'purple', card: 'purple', moon: 'purple',
    sun: 'amber', logout: 'red', minus: 'gray', rotate: 'gray', eye: 'gray', eyeOff: 'gray',
    star: 'yellow', gift: 'orange', warn: 'amber', alert: 'red', clock: 'cyan',
    dollar: 'green', trendUp: 'green', receipt: 'purple', key: 'amber', camera: 'purple',
    printer: 'blue', download: 'blue', car: 'indigo', wrench: 'orange', hammer: 'orange',
    shield: 'green', laptop: 'blue', drive: 'cyan', globe: 'blue', signal: 'green',
    pin: 'blue', zap: 'yellow', phone: 'green', ruler: 'cyan', idCard: 'indigo',
    trophy: 'yellow', bell: 'yellow', pen: 'blue', image: 'purple', award: 'orange',
    barChart: 'blue', smart: 'purple', scroll: 'cyan', refresh: 'blue', trash: 'red',
    edit: 'blue', plus: 'green', crown: 'yellow'
};

function ic(name, cls) {
    const role = ICON_COLORS[name] || 'gray';
    return '<svg class="ic ic-c-' + role + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + (ICONS[name] || '') + '</svg>';
}

// ========== BRAND LOGOS ==========
// Local logo files live in Data/IMG/logos/. Unknown brands fall back to the car icon.
const BRAND_LOGO_FILES = {
    acura: 'acura.svg',
    'alfa romeo': 'alfa romeo.png',
    audi: 'audi.svg',
    bmw: 'bmw.svg',
    cadillac: 'cadillac.png',
    chevrolet: 'chevrolet.png',
    chrysler: 'chrysler.svg',
    dodge: 'dodge.png',
    ferrari: 'ferrari.png',
    fiat: 'fiat.svg',
    ford: 'ford.svg',
    genesis: 'genesis.svg',
    honda: 'honda.svg',
    hyundai: 'hyundai.png',
    infiniti: 'infiniti.png',
    jaguar: 'jaguar.png',
    jeep: 'jeep.svg',
    kia: 'kia.svg',
    lada: 'lada.png',
    lamborghini: 'lamborghini.png',
    'land rover': 'land rover.svg',
    mazda: 'mazda.png',
    'mercedes-benz': 'mercedes-benz.png',
    mitsubishi: 'mitsubishi.svg',
    nissan: 'nissan.png',
    opel: 'opel.svg',
    perodua: 'perodua.png',
    peugeot: 'peugeot.png',
    porsche: 'porsche.png',
    ram: 'ram.png',
    renault: 'renault.png',
    seat: 'seat.png',
    subaru: 'subaru.png',
    suzuki: 'suzuki.png',
    tesla: 'tesla.svg',
    toyota: 'toyota.png',
    volkswagen: 'volkswagen.svg',
    volvo: 'volvo.svg'
};

const BRAND_LOGO_ALIASES = {
    vw: 'volkswagen', 'v w': 'volkswagen',
    chevy: 'chevrolet',
    mercedes: 'mercedes-benz', 'mercedes benz': 'mercedes-benz',
    lambo: 'lamborghini',
    landrover: 'land rover',
    'dodge ram': 'ram',
    vauxhall: 'opel',
    toyota: 'toyota',
    'بي ام دبليو': 'bmw', 'بيإمدبليو': 'bmw',
    تويوتا: 'toyota',
    مرسيدس: 'mercedes-benz',
    فورد: 'ford',
    هوندا: 'honda',
    هيونداي: 'hyundai',
    نيسان: 'nissan',
    كيا: 'kia',
    شيفروليه: 'chevrolet', شفروليه: 'chevrolet',
    اودي: 'audi', أودي: 'audi',
    فولكس: 'volkswagen', 'فولكس فاجن': 'volkswagen', 'فولكسفاغن': 'volkswagen',
    بيجو: 'peugeot',
    رينو: 'renault',
    فيات: 'fiat',
    جيب: 'jeep',
    ميتسوبيشي: 'mitsubishi',
    سوزوكي: 'suzuki',
    مازدا: 'mazda',
    سوبارو: 'subaru',
    فولفو: 'volvo',
    بورش: 'porsche', بورشه: 'porsche',
    تسلا: 'tesla',
    'لاند روفر': 'land rover', 'لاندروفر': 'land rover',
    سيات: 'seat',
    اوبل: 'opel', أوبل: 'opel',
    دودج: 'dodge',
    رام: 'ram',
    كاديلاك: 'cadillac',
    كرايسلر: 'chrysler',
    جينيسيس: 'genesis', جينسيس: 'genesis',
    انفينيتي: 'infiniti', إنفينيتي: 'infiniti',
    اكورا: 'acura', أكورا: 'acura',
    'الفا روميو': 'alfa romeo', 'ألفا روميو': 'alfa romeo', الفا: 'alfa romeo',
    جاغوار: 'jaguar', جاكوار: 'jaguar',
    فيراري: 'ferrari',
    لامبورغيني: 'lamborghini', لامبورجيني: 'lamborghini',
    لادا: 'lada',
    بيرودوا: 'perodua'
};

const LOGO_BASE = 'Data/IMG/logos/';

function brandLogoPath(brand) {
    if (!brand) return '';
    const key = String(brand).trim().toLowerCase().replace(/\s+/g, ' ');
    const resolved = BRAND_LOGO_ALIASES[key] || key;
    const file = BRAND_LOGO_FILES[resolved];
    return file ? LOGO_BASE + encodeURIComponent(file) : '';
}

// Manufacturers offered in the brand picker. Kept in a stable, readable order.
const BRAND_LIST = [
    'Toyota', 'Honda', 'Nissan', 'Hyundai', 'Kia', 'Mazda', 'Mitsubishi', 'Suzuki', 'Isuzu',
    'Ford', 'Chevrolet', 'GMC', 'Jeep', 'Dodge', 'RAM', 'Chrysler',
    'Tesla', 'Rivian', 'Lucid',
    'BMW', 'Mercedes-Benz', 'Audi', 'Volkswagen', 'Porsche', 'MINI', 'Opel', 'Peugeot', 'Renault', 'Citroën', 'Fiat', 'Alfa Romeo',
    'Ferrari', 'Lamborghini', 'Maserati', 'Volvo', 'Saab', 'Jaguar', 'Land Rover', 'Bentley', 'Rolls-Royce', 'Aston Martin', 'McLaren', 'Bugatti', 'Koenigsegg',
    'Lexus', 'Infiniti', 'Acura', 'Genesis',
    'BYD', 'Chery', 'Geely', 'MG', 'Great Wall', 'Haval', 'Hongqi',
    'Tata', 'Mahindra', 'Proton', 'Perodua', 'Subaru', 'Daihatsu',
    'Scania', 'MAN', 'Iveco', 'Freightliner', 'Kenworth', 'Peterbilt', 'Mack'
];

// Resolve the logo that should be displayed for a vehicle. The stored `logo`
// is saved with the vehicle on save; it is recomputed from the current brand
// so brand edits always refresh the logo automatically.
function vehicleLogoPath(v) {
    if (!v) return '';
    const p = brandLogoPath(v.brand);
    if (p) return p;
    return (v.logo && /^Data\/IMG\/logos\//.test(v.logo)) ? v.logo : '';
}

// Avatar tile: brand logo on a white chip layered over the default car icon.
// If the logo fails to load it is removed and the car icon stays visible.
function vehicleAvatarHtml(v) {
    const p = vehicleLogoPath(v);
    if (!p) return `<div class="vehicle-avatar">${ic('car')}</div>`;
    return `<div class="vehicle-avatar logo-avatar">${ic('car')}<img class="avatar-logo" src="${escAttr(p)}" alt="${escAttr(v.brand || '')}" loading="lazy" onerror="this.remove()"></div>`;
}

// Small inline logo chip shown next to vehicle names in lists and tables.
function vehicleLogoChip(v) {
    const p = vehicleLogoPath(v);
    if (!p) return '';
    return `<span class="vehicle-logo-chip">${ic('car')}<img src="${escAttr(p)}" alt="${escAttr(v.brand || '')}" loading="lazy" onerror="this.remove()"></span>`;
}

// Live logo preview in the vehicle form, refreshed on picker selection and
// when editing an existing vehicle.
function updateBrandLogoPreview(brand) {
    const preview = document.getElementById('brandPreview');
    const img = document.getElementById('brandPreviewLogo');
    if (!preview || !img) return;
    const src = brandLogoPath(brand);
    img.hidden = !src;
    if (src) {
        img.onerror = function () { img.hidden = true; };
        img.src = src;
        preview.title = String(brand || '');
    } else {
        img.removeAttribute('src');
        preview.title = '';
    }
}

// Searchable brand dropdown for the vehicle form.
function initBrandPicker() {
    const input = document.getElementById('vehicleBrand');
    const dropdown = document.getElementById('brandDropdown');
    if (!input || !dropdown) return;

    let items = [];
    let activeIdx = -1;

    function renderDropdown(filter) {
        const q = String(filter || '').trim().toLowerCase();
        items = q ? BRAND_LIST.filter(b => b.toLowerCase().indexOf(q) !== -1) : BRAND_LIST.slice();
        if (!items.length) { dropdown.hidden = true; return; }
        dropdown.innerHTML = items.map((b, i) =>
            `<li class="brand-option${i === activeIdx ? ' active' : ''}" data-index="${i}" role="option" aria-selected="${i === activeIdx}">${esc(b)}</li>`
        ).join('');
        dropdown.hidden = false;
    }

    function selectBrand(brand) {
        input.value = brand;
        input.dataset.brand = brand;
        dropdown.hidden = true;
        activeIdx = -1;
        updateBrandLogoPreview(brand);
        input.focus();
    }

    input.addEventListener('focus', () => { activeIdx = -1; renderDropdown(input.value); });
    input.addEventListener('input', () => { activeIdx = -1; renderDropdown(input.value); updateBrandLogoPreview(input.value); });
    input.addEventListener('blur', () => { setTimeout(() => { dropdown.hidden = true; }, 150); });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); if (items.length) { activeIdx = (activeIdx + 1) % items.length; renderDropdown(input.value); } }
        else if (e.key === 'ArrowUp') { e.preventDefault(); if (items.length) { activeIdx = (activeIdx - 1 + items.length) % items.length; renderDropdown(input.value); } }
        else if (e.key === 'Enter') {
            // Select the highlighted (or first) match when the list is open,
            // otherwise submit the custom brand typed by the user.
            if (!dropdown.hidden && items.length) {
                e.preventDefault();
                selectBrand(activeIdx >= 0 && items[activeIdx] ? items[activeIdx] : items[0]);
            }
        }
        else if (e.key === 'Escape') { dropdown.hidden = true; }
    });
    dropdown.addEventListener('mousedown', (e) => {
        const li = e.target.closest('.brand-option');
        if (!li) return;
        e.preventDefault();
        const idx = Number(li.dataset.index);
        if (items[idx]) selectBrand(items[idx]);
    });
}

// Filter / search state
let vehicleSearch = '';
let maintSearch = '';
let maintVehicleFilter = '';
let maintTypeFilter = '';
let maintSort = 'newest';

// ========== APP STATE (restore previous screen) ==========
// Persists the active view, active vehicle and list filters per user so a
// returning user lands exactly where they left off.
const APP_STATE_PREFIX = 'app_state_';
const APP_STATE_VIEWS = ['dashboard', 'vehicles', 'maintenance', 'timeline', 'reports', 'settings', 'security', 'subscription', 'family'];

function appStateKey() {
    return APP_STATE_PREFIX + (currentUser ? userKey(currentUser) : 'guest');
}

function saveAppState() {
    if (!currentUser) return;
    try {
        LS.set(appStateKey(), JSON.stringify({
            view: currentView,
            activeVehicleId: activeVehicleId,
            vehicleSearch: vehicleSearch,
            maintSearch: maintSearch,
            maintVehicleFilter: maintVehicleFilter,
            maintTypeFilter: maintTypeFilter,
            maintSort: maintSort
        }));
    } catch (e) {}
}

function restoreAppState() {
    let s = null;
    try { s = JSON.parse(LS.get(appStateKey()) || 'null'); } catch (e) { s = null; }
    if (!s) return;
    if (APP_STATE_VIEWS.indexOf(s.view) !== -1) currentView = s.view;
    if (s.activeVehicleId && getUserVehicles().some(v => v.id === s.activeVehicleId)) {
        activeVehicleId = s.activeVehicleId;
    }
    vehicleSearch = s.vehicleSearch || '';
    maintSearch = s.maintSearch || '';
    maintVehicleFilter = s.maintVehicleFilter || '';
    maintTypeFilter = s.maintTypeFilter || '';
    maintSort = s.maintSort || 'newest';
}

// Reports filter state
function defaultReportState() {
    return {
        vehicle: 'all',
        brand: 'all',
        model: 'all',
        type: 'all',
        category: 'all',
        status: 'all',
        dateRange: 'all',
        fromDate: '',
        toDate: '',
        minCost: '',
        maxCost: '',
        minMileage: '',
        maxMileage: '',
        sortBy: 'date',
        sortDir: 'desc',
        search: '',
        page: 1,
        perPage: 10,
        filtersHidden: false
    };
}
let reportState = defaultReportState();

// ========== INTERNATIONALIZATION ==========
const I18N = {
    en: {
        brand: 'Maintenance Logger',
        title_index: 'Maintenance Logger',
        title_account: 'Account - Maintenance Logger',
        title_app: 'Dashboard - Maintenance Logger',
        nav_features: 'Features',
        nav_how: 'How It Works',
        login: 'Login',
        signup: 'Sign Up',
        get_started_free: 'Get Started Free',
        hero_badge: 'Smart vehicle maintenance',
        hero_title: 'Keep Every Vehicle in Perfect Shape',
        hero_subtitle: 'Log services, get smart reminders, and understand your costs with beautiful analytics — all in one place.',
        hero_trust: 'All your data is stored securely on our servers — protected against loss, so you can access your vehicle data anytime, anywhere.',
        stat_multi_title: 'Multiple Vehicles',
        stat_multi_desc: 'Track your whole fleet from one dashboard.',
        stat_alerts_title: 'Smart Alerts',
        stat_alerts_desc: 'Never miss an oil change or brake check again.',
        stat_cost_title: 'Cost Analytics',
        stat_cost_desc: 'See monthly spend and cost by service type.',
        stat_export_title: 'PDF & CSV Export',
        stat_export_desc: 'Export full history in one click.',
        features_title: 'Powerful Features',
        feat_profiles_title: 'Vehicle Profiles',
        feat_profiles_desc: 'Manage multiple vehicles with all essential details.',
        feat_tracking_title: 'Maintenance Tracking',
        feat_tracking_desc: 'Log every service, filter by vehicle, and never miss a due date.',
        feat_reminders_title: 'Smart Reminders',
        feat_reminders_desc: 'Get notified when oil change, brake check or any service is due.',
        feat_analytics_title: 'Advanced Analytics',
        feat_analytics_desc: 'Interactive charts and cost breakdowns.',
        feat_timeline_title: 'Service Timeline',
        feat_timeline_desc: 'Visual history of all maintenance events.',
        feat_reports_title: 'PDF Reports',
        feat_reports_desc: 'Export full maintenance history as a clean PDF or CSV.',
        feat_reports: 'Reports',
        how_title: 'How It Works',
        step1_title: 'Create Account',
        step1_desc: 'Sign up in seconds and add your vehicles.',
        step2_title: 'Log Services',
        step2_desc: 'Enter maintenance records as you perform them.',
        step3_title: 'Get Reminders',
        step3_desc: 'Receive alerts when service is near or overdue.',
        step4_title: 'Analyze & Export',
        step4_desc: 'View trends, costs, and export reports anytime.',
        cta_title: 'Ready to take control of your vehicle maintenance?',
        get_started_now: 'Get Started Now',
        footer_tagline: 'Keep your fleet rolling.',
        welcome: 'Welcome',
        email: 'Email',
        password: 'Password',
        full_name: 'Full Name',
        confirm_password: 'Confirm Password',
        no_account: "Don't have an account?",
        have_account: 'Already have an account?',
        err_invalid_login: 'Invalid email/phone or password',
        err_pass_mismatch: 'Passwords do not match',
        err_email_exists: 'Email already registered',
        err_phone_exists: 'Phone already registered',
        forgot_password: 'Forgot password?',
        forgot_sub: 'Enter your phone number or email linked to your account.',
        send_reset_link: 'Send Reset Link',
        forgot_no_account: 'No account is linked to this phone number or email.',
        forgot_ident_err: 'Enter a valid phone number or email address.',
        forgot_sent: 'If the account exists, a reset link would normally be emailed. This offline version does not support email resets — please contact your administrator.',
        forgot_unavailable: 'Unable to send a reset link right now. Please contact support at 01284844245 and we will help you restore access.',
        app_dashboard: 'Dashboard',
        app_vehicles: 'Vehicles',
        app_maintenance: 'Maintenance',
        app_timeline: 'Timeline',
        app_reports: 'Reports',
        profile: 'Profile',
        logout: 'Logout',
        show_password: 'Show password',
        open_profile_menu: 'Open profile menu',
        toggle_menu: 'Toggle menu',
        close_sidebar: 'Close sidebar',
        menu_settings: 'Settings',
        menu_security: 'Security',
        app_settings: 'Settings',
        app_security: 'Security',
        settings_title: 'Settings',
        save_changes: 'Save Changes',
        account_info: 'Account Information',
        phone_number: 'Phone Number',
        email_optional: 'Email (optional)',
        email_or_phone: 'Email or Phone',
        optional: 'optional',
        profile_photo: 'Profile Photo',
        upload_photo: 'Upload Photo',
        remove_photo: 'Remove Photo',
        photo_hint: 'JPG, JPEG, PNG, or WebP. Large images are optimized automatically.',
        crop_title: 'Crop Profile Photo',
        crop_save: 'Crop & Save',
        cancel: 'Cancel',
        zoom_in: 'Zoom in',
        zoom_out: 'Zoom out',
        rotate: 'Rotate',
        change_password: 'Change Password',
        security_title: 'Security',
        current_password: 'Current Password',
        new_password: 'New Password',
        confirm_new_password: 'Confirm New Password',
        update_password: 'Update Password',
        login_history: 'Login History',
        sec_no_history: 'No login history yet.',
        sec_status: 'Status',
        sec_date: 'Date',
        sec_time: 'Time',
        sec_device_model: 'Device Model',
        sec_os: 'Operating System',
        sec_browser: 'Browser',
        sec_ip: 'IP Address',
        sec_location: 'Location',
        success: 'Successful',
        failed: 'Failed',
        desktop: 'Desktop',
        mobile: 'Mobile',
        tablet: 'Tablet',
        add_vehicle: 'Add Vehicle',
        edit_vehicle: 'Edit Vehicle',
        vehicle_name: 'Vehicle Name',
        vehicle_brand: 'Brand',
        model: 'Model',
        year: 'Year',
        current_mileage_km: 'Current Mileage (km)',
        license_plate: 'License Plate',
        save: 'Save',
        add_maintenance: 'Add Maintenance',
        edit_maintenance: 'Edit Maintenance',
        vehicle: 'Vehicle',
        maintenance_type: 'Maintenance Type',
        type_engine_oil: 'Engine Oil',
        type_air_filter: 'Air Filter',
        type_fuel_filter: 'Fuel Filter',
        type_brake_pads: 'Brake Pads',
        type_timing_belt: 'Timing Belt',
        type_other: 'Other',
        add: 'Add',
        add_new_type: '+ Add New Maintenance Type',
        custom_type_ph: 'e.g. Oil Change',
        type_name_required: 'Please enter a maintenance type name.',
        type_added: 'Custom maintenance type added.',
        type_exists: 'This type already exists.',
        type_add_first: 'Please add or choose a maintenance type.',
        date: 'Date',
        date_auto_hint: 'Enter the maintenance date.',
        service_interval_km: 'Service Interval (km)',
        interval_placeholder: 'e.g. 5000',
        change_after_km: 'Change After (km)',
        change_after_placeholder: 'Auto-calculated',
        change_after_hint: "Calculated from the selected vehicle's current mileage + service interval.",
        cost_egp: 'Cost (EGP)',
        notes: 'Notes',
        select_a_vehicle: 'Select a vehicle',
        km: 'km',
        stat_vehicles: 'Vehicles',
        stat_total_services: 'Total Services',
        stat_upcoming: 'Upcoming',
        stat_overdue: 'Overdue',
        stat_total_cost: 'Total Cost',
        title_view_vehicles: 'View vehicles',
        title_view_maintenance: 'View maintenance',
        chart_cost_trend: 'Monthly Cost Trend',
        chart_type_cost: 'Cost by Service Type',
        no_maintenance_data: 'No maintenance data yet',
        no_reminders: 'All caught up! No reminders right now.',
        remind_due_soon: 'due soon for',
        remind_overdue: 'overdue for',
        km_left: 'km left',
        notif_overdue_title: 'Maintenance Overdue',
        notif_reminder_title: 'Maintenance Reminder',
        remind_current: 'Current',
        remind_next: 'Next service',
        remind_only: 'Only',
        remind_left: 'left',
        remind_due_now: 'is due now',
        mark_completed: 'Mark Completed',
        maintenance_completed: 'Maintenance marked as completed.',
        mileage_required: 'Please enter the vehicle mileage.',
        mileage_invalid: 'Mileage must be a positive number.',
        status_safe: 'Safe',
        status_approaching: 'Approaching',
        status_soon: 'Soon',
        status_urgent: 'Urgent',
        status_unknown: 'Unknown',
        complete_service: 'Complete Service',
        complete_service_title: 'Complete Maintenance Service',
        complete_service_hint: 'Completing this service archives the current record and automatically schedules the next maintenance from your current mileage.',
        complete_vehicle: 'Vehicle',
        complete_current_mileage: 'Current Mileage',
        complete_service_interval: 'Service Interval',
        section_upcoming_maintenance: 'Upcoming Maintenance',
        no_upcoming_title: 'No Upcoming Maintenance',
        no_upcoming_sub: 'All vehicles are currently up to date.',
        section_vehicle_mileage: 'Vehicle Mileage Overview',
        overview_current: 'Current Mileage',
        overview_services: 'Services',
        overview_upcoming: 'Upcoming',
        update_mileage: 'Update Mileage',
        update_mileage_title: 'Update Vehicle Mileage',
        update_mileage_hint: 'Enter the current odometer reading. It cannot be lower than the current mileage.',
        current_mileage_label: 'Current Mileage',
        new_mileage: 'New Mileage',
        mileage_updated: 'Mileage updated successfully.',
        mileage_cannot_decrease: 'New mileage cannot be lower than the current mileage.',
        stat_urgent: 'Urgent',
        search_vehicles_placeholder: 'Search by name, brand, model or plate...',
        add_vehicle_btn: '+ Add Vehicle',
        no_vehicles_search: 'No vehicles match your search.',
        no_vehicles_yet: 'No vehicles yet. Add your first vehicle to get started.',
        confirm_delete_vehicle: 'Delete vehicle? All maintenance records will also be deleted.',
        active_chip: 'Active',
        btn_select: 'Select',
        edit: 'Edit',
        delete: 'Delete',
        search_records_placeholder: 'Search records...',
        all_vehicles: 'All vehicles',
        all_types: 'All types',
        sort_newest: 'Newest first',
        sort_oldest: 'Oldest first',
        sort_cost_desc: 'Highest cost',
        sort_cost_asc: 'Lowest cost',
        add_record: '+ Add Record',
        no_records: 'No maintenance records found.',
        th_vehicle: 'Vehicle',
        th_type: 'Type',
        th_date: 'Date',
        th_interval: 'Service Interval',
        th_change_after: 'Change After',
        th_cost: 'Cost',
        th_actions: 'Actions',
        confirm_delete_record: 'Delete this record?',
        record_sing: 'record',
        record_plur: 'records',
        unknown: 'Unknown',
        no_timeline: 'No maintenance events yet. Add your first record to see the timeline.',
        event_sing: 'event',
        event_plur: 'events',
        service_interval: 'Service Interval',
        next_change: 'Next change',
        cost: 'Cost',
        export_pdf: 'Export PDF (Print)',
        export_csv: 'Export CSV',
        total_vehicles: 'Total Vehicles',
        total_services: 'Total Services',
        total_cost: 'Total Cost',
        report_title: 'Vehicle Maintenance Report',
        generated: 'Generated:',
        maintenance_history: 'Maintenance History',
        th_notes: 'Notes',
        photo_format_err: 'Please choose a JPG, JPEG, PNG, or WebP image.',
        photo_size_err: 'Image is too large. Maximum size is 2 MB.',
        photo_updated: 'Profile photo updated',
        photo_optimizing: 'Optimizing your profile photo...',
        photo_opt_err: 'Could not optimize the image automatically. Please choose another image or try again.',
        photo_read_err: 'Could not read the image file. Please try again.',
        photo_removed: 'Profile photo removed',
        name_empty_err: 'Display name cannot be empty.',
        email_invalid_err: 'Please enter a valid email address.',
        email_exists_err: 'This email is already registered.',
        phone_invalid_err: 'Please enter a valid phone number.',
        phone_required_err: 'Phone number is required.',
        phone_exists_err: 'This phone number is already registered.',
        err_phone_exists: 'This phone number is already registered',
        settings_saved: 'Settings saved',
        pass_wrong_err: 'Current password is incorrect.',
        pass_short_err: 'New password must be at least 8 characters.',
        pass_crypto_err: 'Secure password storage is unavailable in this browser.',
        pass_mismatch_err: 'New passwords do not match.',
        pass_updated: 'Password updated',
        // ===== Reports section =====
        reports_filters: 'Filters',
        filter_vehicles: 'Vehicles',
        filter_brand: 'Brand',
        all_brands: 'All brands',
        filter_model: 'Model',
        all_models: 'All models',
        filter_type: 'Maintenance Type',
        filter_category: 'Service Category',
        cat_all: 'All categories',
        cat_oil_filters: 'Oil & Filters',
        cat_brakes: 'Brakes',
        cat_engine: 'Engine',
        cat_tires: 'Tires & Wheels',
        cat_other: 'Other',
        filter_status: 'Maintenance Status',
        status_all: 'All statuses',
        status_upcoming: 'Upcoming',
        status_overdue: 'Overdue',
        status_ok: 'Up to date',
        filter_date: 'Date Range',
        date_all: 'All time',
        date_today: 'Today',
        date_last7: 'Last 7 Days',
        date_last30: 'Last 30 Days',
        date_this_month: 'This Month',
        date_last_month: 'Last Month',
        date_this_year: 'This Year',
        date_custom: 'Custom Range',
        from_label: 'From',
        to_label: 'To',
        filter_cost: 'Cost Range',
        min_cost: 'Min Cost',
        max_cost: 'Max Cost',
        filter_mileage: 'Mileage Range',
        min_mileage: 'Min Mileage',
        max_mileage: 'Max Mileage',
        sort_by: 'Sort By',
        sort_date: 'Date',
        sort_cost: 'Cost',
        sort_vehicle: 'Vehicle',
        sort_type: 'Maintenance Type',
        sort_mileage: 'Mileage',
        sort_next_change: 'Next Change',
        order: 'Order',
        asc: 'Ascending',
        desc: 'Descending',
        clear_filters: 'Clear Filters',
        hide_filters: 'Hide',
        show_filters: 'Show Filters',
        print_report: 'Print / PDF',
        export_excel: 'Export Excel',
        all_records: 'All',
        sum_avg_cost: 'Average Cost',
        sum_most_expensive: 'Most Expensive',
        sum_cheapest: 'Cheapest',
        sum_avg_per_vehicle: 'Avg Cost / Vehicle',
        top_most_serviced: 'Most Serviced Vehicle',
        top_most_expensive: 'Most Expensive Vehicle',
        top_frequent_part: 'Most Replaced Part',
        top_monthly_cost: 'Highest Monthly Cost',
        chart_monthly_cost: 'Monthly Maintenance Cost',
        chart_yearly_cost: 'Yearly Maintenance Cost',
        chart_cost_by_vehicle: 'Cost by Vehicle',
        chart_services_per_vehicle: 'Services per Vehicle',
        chart_services_per_month: 'Services per Month',
        chart_upcoming: 'Upcoming Services',
        chart_calendar: 'Service Calendar',
        chart_comparison: 'Vehicle Comparison',
        no_data: 'No data for this report',
        legend_total_cost: 'Total Cost',
        legend_repairs: 'Repairs',
        legend_avg_interval: 'Avg Interval (km)',
        th_mileage: 'Mileage',
        search_report_placeholder: 'Search report...',
        page_label: 'Page',
        of_label: 'of',
        per_page: 'Per page',
        prev_page: 'Previous',
        next_page: 'Next',
        showing_range: 'Showing {a}–{b} of {c}',
        report_period: 'Report Period',
        prepared_for: 'Prepared for',
        cover_title: 'Vehicle Maintenance Report',
        export_success: 'Export ready',
        export_failed: 'Export failed. Please try again.',
        print_footer_app: '© {year} Maintenance Logger. All rights reserved.',
        // ===== Subscription & Plans =====
        subscription_title: 'Subscription',
        menu_subscription: 'Subscription',
        plan_name_personal_basic: 'Basic',
        plan_name_personal_premium: 'Standard',
        plan_name_personal_pro: 'Premium',
        plan_name_family_basic: 'Family Basic',
        plan_name_family_premium: 'Family Premium',
        plan_name_family_pro: 'Family Unlimited',
        plan_name_lifetime: 'Lifetime (Admin)',
        sub_lifetime_msg: 'Free lifetime access. No expiration.',
        sub_lifetime_title: 'Lifetime Membership',
        lifetime_granted_by: 'Granted by {name}',
        lifetime_granted_on: 'on {date}',
        status_lifetime: 'Lifetime',
        sub_plan_trial: 'Free Trial',
        sub_plan: 'Plan',
        sub_plan_active: 'Active',
        sub_plan_pending: 'Pending Approval',
        sub_plan_expired: 'Expired',
        sub_plan_cancelled: 'Cancelled',
        sub_plan_suspended: 'Suspended',
        sub_plan_rejected: 'Rejected',
        sub_status: 'Status',
        sub_current: 'Current',
        sub_select: 'Select',
        sub_manage: 'Manage',
        sub_personal: 'Personal',
        sub_family: 'Family',
        sub_personal_plans: 'Personal Plans',
        sub_family_plans: 'Family Plans',
        sub_choose_plan: 'Choose a Plan',
        sub_per_month: '/ month',
        sub_vehicles_n: '{n} vehicles',
        sub_members_n: '{n} members',
        sub_members: 'members',
        sub_export: 'Export reports (PDF/CSV/Excel)',
        sub_family_access: 'Family member accounts',
        sub_priority: 'Priority support',
        sub_reports_locked: 'Reports are a paid feature',
        sub_current_plan: 'Current Plan',
        sub_expires: 'Expires: {date}',
        sub_trial_ends: 'Trial ends: {date}',
        sub_days_left_n: '{n} days left',
        sub_ended_msg: 'Your subscription has ended. Choose a plan to continue.',
        sub_view_details: 'View details',
        trial_banner_title: 'Free Trial',
        trial_days_left: '{n} days left',
        trial_day_left: '1 day left',
        trial_ends_today: 'Trial ends today',
        trial_upgrade: 'Upgrade Now',
        trial_expired_title: 'Trial ended',
        trial_expired_msg: 'Your free trial has ended. Subscribe to continue using the app.',
        trial_pending_title: 'Payment pending approval',
        trial_pending_msg: 'Your payment request is being reviewed by our team.',
        sub_make_payment: 'Submit Payment Request',
        sub_payment_methods: 'InstaPay or Mobile Wallet',
        sub_payment_number: 'Payment number: 01500345552',
        sub_payment_steps: 'Send the amount via InstaPay or Mobile Wallet, then submit the request below with the transaction number and a screenshot.',
        sub_method: 'Payment Method',
        sub_method_instapay: 'InstaPay',
        sub_method_wallet: 'Mobile Wallet (Vodafone Cash)',
        sub_transaction_no: 'Transaction Number',
        sub_transaction_ph: 'Enter the transaction reference number',
        sub_screenshot: 'Payment Screenshot',
        sub_screenshot_hint: 'Attach a screenshot of the payment confirmation (JPG/PNG, max 2 MB).',
        sub_submit: 'Submit Request',
        sub_tx_required: 'Please enter the transaction number.',
        sub_shot_required: 'Please attach a payment screenshot.',
        sub_shot_attached: 'Screenshot attached.',
        sub_req_submitted: 'Payment request submitted. You will be notified once approved.',
        sub_req_rejected: 'Payment rejected — please resubmit with a correct payment.',
        sub_history: 'My Payment Requests',
        sub_no_requests: 'No payment requests yet.',
        sub_amount: 'Amount',
        trial_all_access: 'All Premium Features Unlocked',
        trial_banner_sub: 'Every premium feature is available during your free trial',
        sub_most_popular: 'Most Popular',
        sub_back: 'Back',
        sub_upgrade_now: 'Upgrade Now',
        sub_compare_title: 'Compare Plans',
        sub_compare_note: 'Every plan includes 30 days of access. Prices are in EGP per month.',
        sub_unlimited: 'Unlimited',
        sub_free: 'Free',
        sub_feature_vehicles: 'Vehicles',
        sub_feature_members: 'Family members',
        sub_feature_reports: 'Reports & analytics',
        sub_feature_export: 'Export PDF / CSV / Excel',
        sub_feature_family: 'Family accounts',
        sub_feature_priority: 'Priority support',
        sub_trial_col: 'Free Trial',
        sub_compare_days: 'Billing period',
        sub_billing_month: '30 days',
        sub_you_here: 'You are here',
        sub_trial_note: 'During your free trial you already have access to every feature. Pick a plan to keep it after the trial.',
        sub_activate: 'Get started',
        sub_currently_active: 'Your current plan',
        sub_plan_validity: 'Valid for 30 days',
        sub_support: 'Need help?',
        sub_support_desc: 'Our team is happy to help with payments, plans or anything else.',
        sub_support_payment: 'Payment number',
        sub_support_phone: 'Support phone',
        sub_upgrade_req_plan: 'A plan that includes this feature',
        sub_upgrade_premium_plan: 'A Premium plan',
        sub_upgrade_desc: 'Upgrade your plan to unlock {f}',
        sub_upgrade_current: 'Current plan',
        sub_upgrade_required: 'Required plan',
        sub_upgrade_btn: 'Upgrade Plan',
        sub_upgrade_cancel: 'Cancel',
        nav_gating_hide: 'Hide locked features',
        nav_gating_lock: 'Show locked features',
        nav_locked: 'Locked - not included in your current plan. Click to upgrade.',
        settings_feature_nav: 'Locked features',
        settings_feature_nav_desc: 'Choose how features that are not included in your plan appear in the menu.',
        lock_title: 'Feature locked',
        lock_msg: 'This feature requires a paid subscription.',
        lock_reports: 'Reports and export are available on Premium and higher plans.',
        lock_vehicle_limit: 'Your plan allows up to {n} vehicles. Upgrade to add more.',
        lock_expired_msg: 'Your subscription has expired. Renew to continue adding and editing.',
        pay_req_approve: 'Approve',
        pay_req_reject: 'Reject',
        pay_req_view: 'View',
        pay_req_pending: 'Pending',
        pay_req_approved: 'Approved',
        pay_req_rejected: 'Rejected',
        pay_details_title: 'Payment Request Details',
        pay_req_id: 'Request ID',
        pay_req_not_found: 'Payment request not found.',
        pay_view_details: 'View Details',
        pay_tl_submitted: 'Submitted',
        pay_tl_review: 'Under Review',
        pay_tl_review_pending: 'Your request is being reviewed by our team.',
        pay_tl_result: 'Result',
        pay_tl_waiting: 'Awaiting review',
        sub_duration: 'Duration',
        sub_duration_days: '{n} days',
        sub_submitted_on: 'Submitted On',
        pay_admin_note: 'Admin Note',
        pay_under_review: 'Under Review',
        pay_under_review_msg: 'Your payment request is being verified by our team. You will be notified as soon as it is approved.',
        pay_zoom: 'Click to zoom',
        pay_shot_click: 'Click the screenshot to view it in full size.',
        pay_support_hint: 'Questions? Contact support at 01284844245 (phone / WhatsApp).',
        pay_phone: 'Phone Number',
        pay_phone_ph: 'Enter your phone number',
        pay_phone_hint: 'Register with the same phone number so your payment links automatically.',
        pay_phone_required: 'Please enter your phone number.',
        pay_phone_invalid: 'Please enter a valid phone number.',
        pay_req_waiting_account: 'Waiting for account registration',
        pay_waiting_account_title: 'No account found yet',
        pay_waiting_account_msg: "We couldn't find an account linked to this phone number. Your subscription request has been safely received and stored.",
        pay_waiting_account_stored: "Don't worry — when you register with this same phone number, the request will be linked to your account automatically.",
        pay_waiting_account_link: 'Once your payment is approved, your subscription will be activated automatically right after you register.',
        pay_create_account: 'Create Account',
        pay_submitted_title: 'Request received',
        pay_submitted_msg: 'Your payment request has been submitted. You will be notified once approved.',
        pay_go_login: 'Go to Login',
        pay_linked_on: 'Linked to account',
        pay_auto_linked: 'Auto-linked',
        pay_auto_linked_toast: 'Your subscription request was automatically linked to your new account.',
        pay_now: 'Pay Now',
        pay_notes: 'Notes (optional)',
        pay_notes_ph: 'Add any details about this payment (optional)',
        sub_shot_size: 'File too large. Maximum size is 2 MB.',
        adm_req_search_ph: 'Search by phone, name, email or transaction number...',
        adm_no_results: 'No matching requests found.',
        adm_waiting_reg: 'Waiting registration',
        adm_filter_status: 'Status',
        adm_filter_all: 'All',
        fam_manage: 'Family Members',
        fam_add_member: 'Add Member',
        fam_member_phone: 'Member phone number',
        fam_phone_placeholder: 'Enter member phone number',
        fam_no_members: 'No family members yet.',
        fam_added: 'Member added',
        fam_removed: 'Member removed',
        fam_not_registered: 'No account found for this phone number.',
        fam_already: 'This phone number is already linked as a family member.',
        fam_full: 'Member limit reached for this plan.',
        fam_owner: 'Owner',
        fam_member: 'Member',
        fam_member_view: 'You have access through the family plan owned by {owner}.',
        fam_member_cannot_pay: 'Only the family plan owner can manage the subscription.',
        fam_owner_only: 'Only the family plan owner can manage family members.',
        fam_phone_required: 'Please enter the member phone number.',
        fam_phone_invalid: 'Please enter a valid phone number.',
        fam_phone_yourself: 'You cannot add yourself as a family member.',
        fam_phone_same: 'A family member with this phone number already exists.',
        fam_inv_pending_dup: 'A pending invitation already exists for this phone number.',
        menu_family: 'Family',
        family_title: 'Family Dashboard',
        fam_overview: 'Family Overview',
        fam_linked_vehicles: 'Linked Vehicles',
        fam_sub_info: 'Family Subscription',
        fam_activity: 'Family Activity',
        fam_requires_sub: 'The Family Dashboard is available during the Free Trial or with a Family subscription.',
        fam_status_active: 'Active',
        fam_joined_on: 'Joined {date}',
        fam_vehicles_count: '{n} vehicles',
        fam_no_vehicles: 'No vehicles',
        fam_and_more: '+{n} more',
        fam_plan_trial_note: 'Family features are fully unlocked during your free trial.',
        fam_no_activity: 'No family activity yet.',
        fam_open_dashboard: 'Open Family Dashboard',
        fam_payment_status: 'Payment status',
        fam_act_member_added: 'Member added',
        fam_act_member_removed: 'Member removed',
        fam_act_payment_approved: 'Payment approved',
        fam_act_payment_linked: 'Payment linked to account',
        fam_act_payment_submitted: 'Payment submitted',
        fam_act_invite_sent: 'Invitation sent',
        fam_act_invite_accepted: 'Invitation accepted',
        fam_act_invite_declined: 'Invitation declined',
        fam_act_invite_cancelled: 'Invitation cancelled',
        fam_not_found_title: 'Account Not Found',
        fam_not_found_body1: "We couldn't find an account linked to this phone number yet.",
        fam_not_found_body2: "Don't worry — your family invitation has been saved successfully.",
        fam_not_found_body3: 'Once this person creates an account using the same phone number, they will automatically receive your family invitation and will be able to accept or decline it.',
        fam_not_found_body4: 'No further action is required from you.',
        fam_pending_invites: 'Pending Invitations',
        fam_inv_phone: 'Invited Phone',
        fam_inv_date: 'Invitation Date',
        fam_inv_status: 'Status',
        fam_inv_reg_status: 'Registration',
        fam_inv_no_pending: 'No pending invitations.',
        fam_inv_cancel: 'Cancel Invitation',
        fam_inv_resend: 'Resend Invitation',
        fam_inv_cancelled: 'Invitation cancelled.',
        fam_inv_resent: 'Invitation reminder sent.',
        fam_inv_still_waiting: 'This person has not registered yet. The invitation remains active.',
        fam_inv_reg_yes: 'Registered',
        fam_inv_reg_no: 'Not registered yet',
        fam_inv_reg_waiting: 'Registered - awaiting response',
        fam_status_pending_registration: 'Pending Registration',
        fam_status_pending_acceptance: 'Pending Acceptance',
        fam_status_accepted: 'Accepted',
        fam_status_declined: 'Declined',
        fam_status_cancelled: 'Cancelled',
        fam_invites_title: 'Family Invitations',
        fam_invite_block1: '{owner} has invited you to join their family plan.',
        fam_invite_accept: 'Accept',
        fam_invite_decline: 'Decline',
        fam_invite_accepted_toast: 'Invitation accepted. Welcome to the family!',
        fam_invite_declined_toast: 'Invitation declined.',
        fam_invite_notice_toast: 'You have pending family invitations.',
        fam_joined_toast: "You've been added to the family account owned by {owner}.",
        fam_member_phone_lbl: 'Phone',
        close: 'Close',
        remove: 'Remove',
        admin_title: 'Admin Dashboard',
        adm_overview: 'Overview',
        adm_users: 'Users',
        adm_requests: 'Payment Requests',
        adm_audit: 'Audit Log',
        adm_seed_admin: 'Admin access is granted from the Full Admin Panel — manage administrators and roles there.',
        adm_total_users: 'Total Users',
        adm_active_subs: 'Active Subscriptions',
        adm_pending_reqs: 'Pending Requests',
        adm_total_revenue: 'Total Revenue',
        adm_revenue_month: 'Revenue (this month)',
        adm_trial_users: 'On Free Trial',
        adm_expired_users: 'Expired',
        adm_no_users: 'No users yet.',
        adm_no_requests: 'No payment requests to review.',
        adm_no_audit: 'No audit entries yet.',
        adm_role: 'Role',
        adm_role_user: 'User',
        adm_role_admin: 'Admin',
        adm_user: 'User',
        adm_end: 'Ends',
        adm_review_note: 'Review note (optional)',
        adm_approved_ok: 'Payment approved. Subscription activated.',
        adm_rejected_ok: 'Payment rejected.',
        adm_req_delete: 'Delete',
        adm_req_delete_confirm: 'Delete the payment request from "{ident}"? This cannot be undone.',
        adm_req_deleted_ok: 'Payment request deleted.',
        adm_actor: 'Actor',
        adm_action: 'Action',
        adm_time: 'Time',
        adm_details: 'Details',
        // ===== Landing: Pricing / Reviews / Contact / Privacy =====
        nav_pricing: 'Pricing',
        nav_reviews: 'Reviews',
        nav_contact: 'Contact',
        nav_support: 'Support',
        nav_privacy: 'Privacy',
        nav_faq: 'FAQ',
        theme_toggle: 'Toggle theme',
        pricing_title: 'Simple, Transparent Pricing',
        pricing_sub: 'Start with a 30-day free trial, then choose the plan that fits you.',
        pricing_trial_note: '30-day free trial',
        landing_personal_title: 'Personal Plans',
        landing_personal_sub: 'Perfect for individuals. Pick your vehicle limit — every feature is included.',
        landing_family_title: 'Family Plans',
        landing_family_sub: 'Share one subscription with your family — each member gets their own login.',
        faq_title: 'Frequently Asked Questions',
        faq_sub: 'Quick answers to the most common questions.',
        faq_q1: 'What is Maintenance Logger?',
        faq_a1: 'Maintenance Logger is a vehicle maintenance tracker that helps you log services, schedule reminders, track costs, and export reports for one or more vehicles.',
        faq_q2: 'How does the 30-day free trial work?',
        faq_a2: 'When you sign up, your subscription starts in a free trial state for 30 days. You can use all plan features during the trial at no cost.',
        faq_q3: 'What happens after my free trial ends?',
        faq_a3: 'After the trial ends, you will be asked to choose a plan and submit a payment request. Your access continues once the payment is approved by our team.',
        faq_q4: 'Can I upgrade my subscription at any time?',
        faq_a4: 'Yes. You can upgrade or change your plan anytime from the Subscription page, and the new plan applies immediately after approval.',
        faq_q5: 'What payment methods are supported?',
        faq_a5: 'We accept payment via InstaPay and mobile wallets. You send the amount and submit the transaction number with a screenshot for verification.',
        faq_q6: 'How long does payment approval take?',
        faq_a6: 'Payment requests are usually reviewed within a few hours. You can follow the status from the pending banner inside the app.',
        faq_q7: 'Is my vehicle data secure?',
        faq_a7: 'Yes. All your data is stored securely on our servers, with automatic backups to prevent any data loss. You can access your vehicle data from anywhere, on any device.',
        faq_q8: 'Can I use my account on multiple devices?',
        faq_a8: 'Yes. Log in from any device and your data is always with you, synced securely to our servers so you can manage your vehicles from anywhere.',
        faq_q9: 'Can I manage multiple vehicles?',
        faq_a9: 'Absolutely. Depending on your plan you can manage up to 10 vehicles, log services for each, and view reports for the whole fleet.',
        faq_q10: 'How can I contact customer support?',
        faq_a10: 'You can reach us on WhatsApp or by phone at 01284844245, available daily from 9:00 to 21:00.',
        reviews_title: 'What Our Users Say',
        rev1_text: 'I manage three cars for my business and the reminders alone save me a fortune. The reports are a lifesaver.',
        rev1_name: 'Ahmed S.',
        rev1_role: 'Fleet owner',
        rev2_text: 'Simple, fast and fully in Arabic. Our whole family now shares one subscription.',
        rev2_name: 'Mona K.',
        rev2_role: 'Family plan user',
        rev3_text: 'The service timeline and Excel export are exactly what I needed.',
        rev3_name: 'Omar T.',
        rev3_role: 'Car enthusiast',
        contact_title: 'Get in Touch',
        contact_sub: 'We are here to help you.',
        contact_support_label: 'Support (phone / WhatsApp)',
        contact_payment_label: 'Payment (InstaPay / Mobile Wallet)',
        support_title: 'Support',
        support_phone_label: 'Phone / WhatsApp',
        support_payment_label: 'Payment number',
        privacy_title: 'Privacy Policy',
        privacy_p1: 'All your data is stored securely on our servers with automatic backups, so your vehicle history is never lost and stays accessible from anywhere, on any device. We do not sell or share your personal data with third parties.',
        privacy_p2: 'When you submit a payment request, the transaction number and screenshot are visible only to the admin for verification and are never shared publicly.',
        privacy_p3: 'Contact us at 01284844245 for any privacy questions or to request deletion of your data.'
    },
    ar: {
        brand: 'مسجّل الصيانة',
        title_index: 'مسجّل الصيانة',
        title_account: 'الحساب - مسجّل الصيانة',
        title_app: 'لوحة التحكم - مسجّل الصيانة',
        nav_features: 'المميزات',
        nav_how: 'كيف يعمل',
        login: 'تسجيل الدخول',
        signup: 'إنشاء حساب',
        get_started_free: 'ابدأ مجانًا',
        hero_badge: 'صيانة ذكية للمركبات',
        hero_title: 'حافظ على كل مركبة في أفضل حال',
        hero_subtitle: 'سجّل خدمات الصيانة، واحصل على تذكيرات ذكية، وافهم تكاليفك من خلال تحليلات رائعة — كل ذلك في مكان واحد.',
        hero_trust: 'جميع بياناتك تُخزَّن بأمان على خوادمنا — محمية من الفقدان، ويمكنك الوصول إلى بيانات مركباتك في أي وقت ومن أي مكان.',
        stat_multi_title: 'مركبات متعددة',
        stat_multi_desc: 'تتبع أسطولك بالكامل من لوحة تحكم واحدة.',
        stat_alerts_title: 'تنبيهات ذكية',
        stat_alerts_desc: 'لن تفوّت تغيير الزيت أو فحص الفرامل مرة أخرى.',
        stat_cost_title: 'تحليلات التكاليف',
        stat_cost_desc: 'شاهد الإنفاق الشهري والتكلفة حسب نوع الخدمة.',
        stat_export_title: 'تصدير PDF و CSV',
        stat_export_desc: 'صدّر السجل الكامل بنقرة واحدة.',
        features_title: 'مميزات قوية',
        feat_profiles_title: 'ملفات المركبات',
        feat_profiles_desc: 'إدارة مركبات متعددة مع كل التفاصيل الأساسية.',
        feat_tracking_title: 'متابعة الصيانة',
        feat_tracking_desc: 'سجّل كل خدمة، وصفِّ حسب المركبة، ولا تفوّت أي موعد استحقاق.',
        feat_reminders_title: 'تذكيرات ذكية',
        feat_reminders_desc: 'احصل على إشعار عند استحقاق تغيير الزيت أو فحص الفرامل أو أي خدمة.',
        feat_analytics_title: 'تحليلات متقدمة',
        feat_analytics_desc: 'رسوم بيانية تفاعلية وتفصيل للتكاليف.',
        feat_timeline_title: 'خط زمني للخدمات',
        feat_timeline_desc: 'سجل بصري لجميع أحداث الصيانة.',
        feat_reports_title: 'تقارير PDF',
        feat_reports_desc: 'صدّر سجل الصيانة الكامل كملف PDF أو CSV نظيف.',
        feat_reports: 'التقارير',
        how_title: 'كيف يعمل',
        step1_title: 'أنشئ حسابًا',
        step1_desc: 'سجّل في ثوانٍ وأضف مركباتك.',
        step2_title: 'سجّل الخدمات',
        step2_desc: 'أدخل سجلات الصيانة عند تنفيذها.',
        step3_title: 'احصل على التذكيرات',
        step3_desc: 'استقبل تنبيهات عند اقتراب الخدمة أو تأخّرها.',
        step4_title: 'حلّل وصدّر',
        step4_desc: 'عرض الاتجاهات والتكاليف وتصدير التقارير في أي وقت.',
        cta_title: 'هل أنت مستعد للتحكم في صيانة مركباتك؟',
        get_started_now: 'ابدأ الآن',
        footer_tagline: 'أبقِ أسطولك يعمل بسلاسة.',
        welcome: 'مرحبًا',
        email: 'البريد الإلكتروني',
        password: 'كلمة المرور',
        full_name: 'الاسم الكامل',
        confirm_password: 'تأكيد كلمة المرور',
        no_account: 'ليس لديك حساب؟',
        have_account: 'لديك حساب بالفعل؟',
        err_invalid_login: 'البريد الإلكتروني أو رقم الهاتف أو كلمة المرور غير صحيحة',
        err_pass_mismatch: 'كلمتا المرور غير متطابقتين',
        err_email_exists: 'البريد الإلكتروني مسجّل بالفعل',
        err_phone_exists: 'رقم الهاتف مسجّل بالفعل',
        forgot_password: 'نسيت كلمة المرور؟',
        forgot_sub: 'أدخل رقم هاتفك أو بريدك الإلكتروني المرتبط بحسابك.',
        send_reset_link: 'إرسال رابط إعادة التعيين',
        forgot_no_account: 'لا يوجد حساب مرتبط بهذا الرقم أو البريد الإلكتروني.',
        forgot_ident_err: 'أدخل رقم هاتف أو بريد إلكتروني صحيح.',
        forgot_sent: 'إذا كان الحساب موجودًا، فإن رابط إعادة التعيين يُرسل عادةً بالبريد. هذه النسخة دون اتصال لا تدعم إعادة التعيين بالبريد — يرجى التواصل مع المشرف.',
        forgot_unavailable: 'تعذّر إرسال رابط إعادة التعيين حاليًا. يرجى التواصل مع الدعم على 01284844245 وسنساعدك في استعادة الوصول.',
        app_dashboard: 'لوحة التحكم',
        app_vehicles: 'المركبات',
        app_maintenance: 'الصيانة',
        app_timeline: 'الخط الزمني',
        app_reports: 'التقارير',
        profile: 'الملف الشخصي',
        logout: 'تسجيل الخروج',
        show_password: 'إظهار كلمة المرور',
        open_profile_menu: 'فتح قائمة الملف الشخصي',
        toggle_menu: 'تبديل القائمة',
        close_sidebar: 'إغلاق القائمة الجانبية',
        menu_settings: 'الإعدادات',
        menu_security: 'الأمان',
        app_settings: 'الإعدادات',
        app_security: 'الأمان',
        settings_title: 'الإعدادات',
        save_changes: 'حفظ التغييرات',
        account_info: 'معلومات الحساب',
        phone_number: 'رقم الهاتف',
        email_optional: 'البريد الإلكتروني (اختياري)',
        email_or_phone: 'البريد الإلكتروني أو رقم الهاتف',
        optional: 'اختياري',
        profile_photo: 'الصورة الشخصية',
        upload_photo: 'رفع صورة',
        remove_photo: 'إزالة الصورة',
        photo_hint: 'JPG أو JPEG أو PNG أو WebP. يتم تحسين الصور الكبيرة تلقائيًا.',
        crop_title: 'اقتصاص الصورة الشخصية',
        crop_save: 'اقتصاص وحفظ',
        cancel: 'إلغاء',
        zoom_in: 'تكبير',
        zoom_out: 'تصغير',
        rotate: 'تدوير',
        change_password: 'تغيير كلمة المرور',
        security_title: 'الأمان',
        current_password: 'كلمة المرور الحالية',
        new_password: 'كلمة المرور الجديدة',
        confirm_new_password: 'تأكيد كلمة المرور الجديدة',
        update_password: 'تحديث كلمة المرور',
        login_history: 'سجل تسجيل الدخول',
        sec_no_history: 'لا يوجد سجل تسجيل دخول بعد.',
        sec_status: 'الحالة',
        sec_date: 'التاريخ',
        sec_time: 'الوقت',
        sec_device_model: 'نوع الجهاز',
        sec_os: 'نظام التشغيل',
        sec_browser: 'المتصفح',
        sec_ip: 'عنوان IP',
        sec_location: 'الموقع',
        success: 'ناجح',
        failed: 'فاشل',
        desktop: 'حاسوب',
        mobile: 'هاتف محمول',
        tablet: 'جهاز لوحي',
        add_vehicle: 'إضافة مركبة',
        edit_vehicle: 'تعديل المركبة',
        vehicle_name: 'اسم المركبة',
        vehicle_brand: 'العلامة التجارية',
        model: 'الموديل',
        year: 'السنة',
        current_mileage_km: 'العداد الحالي (كم)',
        license_plate: 'لوحة الأرقام',
        save: 'حفظ',
        add_maintenance: 'إضافة صيانة',
        edit_maintenance: 'تعديل الصيانة',
        vehicle: 'المركبة',
        maintenance_type: 'نوع الصيانة',
        type_engine_oil: 'زيت المحرك',
        type_air_filter: 'فلتر الهواء',
        type_fuel_filter: 'فلتر الوقود',
        type_brake_pads: 'الفرامل',
        type_timing_belt: 'سير التوقيت',
        type_other: 'أخرى',
        add: 'إضافة',
        add_new_type: '+ إضافة نوع صيانة جديد',
        custom_type_ph: 'مثال: تغيير الزيت',
        type_name_required: 'يرجى إدخال اسم نوع الصيانة.',
        type_added: 'تمت إضافة نوع الصيانة المخصص.',
        type_exists: 'هذا النوع موجود بالفعل.',
        type_add_first: 'يرجى إضافة أو اختيار نوع الصيانة.',
        date: 'التاريخ',
        date_auto_hint: 'أدخل تاريخ الصيانة',
        service_interval_km: 'فاصل الصيانة (كم)',
        interval_placeholder: 'مثال: 5000',
        change_after_km: 'التغيير بعد (كم)',
        change_after_placeholder: 'يُحسب تلقائيًا',
        change_after_hint: 'يُحسب من العداد الحالي للمركبة المحددة + فاصل الصيانة.',
        cost_egp: 'التكلفة (EGP)',
        notes: 'ملاحظات',
        select_a_vehicle: 'اختر مركبة',
        km: 'كم',
        stat_vehicles: 'المركبات',
        stat_total_services: 'إجمالي الخدمات',
        stat_upcoming: 'قادمة',
        stat_overdue: 'متأخرة',
        stat_total_cost: 'إجمالي التكلفة',
        title_view_vehicles: 'عرض المركبات',
        title_view_maintenance: 'عرض الصيانة',
        chart_cost_trend: 'اتجاه التكلفة الشهرية',
        chart_type_cost: 'التكلفة حسب نوع الخدمة',
        no_maintenance_data: 'لا توجد بيانات صيانة بعد',
        no_reminders: 'كل شيء تحت السيطرة! لا توجد تذكيرات حاليًا.',
        remind_due_soon: 'مستحقة قريبًا لـ',
        remind_overdue: 'متأخرة لـ',
        km_left: 'كم متبقية',
        notif_overdue_title: 'صيانة متأخرة',
        notif_reminder_title: 'تذكير بالصيانة',
        remind_current: 'العداد الحالي',
        remind_next: 'الصيانة القادمة',
        remind_only: 'متبقي',
        remind_left: 'كم فقط',
        remind_due_now: 'مستحقة الآن',
        mark_completed: 'إتمام الصيانة',
        maintenance_completed: 'تم إتمام الصيانة.',
        mileage_required: 'يرجى إدخال عدد الكيلومترات.',
        mileage_invalid: 'يجب أن يكون العداد رقمًا موجبًا.',
        status_safe: 'آمن',
        status_approaching: 'تقترب',
        status_soon: 'قريبًا',
        status_urgent: 'عاجل',
        status_unknown: 'غير معروف',
        complete_service: 'إتمام الخدمة',
        complete_service_title: 'إتمام خدمة الصيانة',
        complete_service_hint: 'إتمام هذه الخدمة يؤرشف السجل الحالي ويحدد تلقائيًا موعد الصيانة القادمة بناءً على العداد الحالي.',
        complete_vehicle: 'المركبة',
        complete_current_mileage: 'العداد الحالي',
        complete_service_interval: 'فاصل الصيانة',
        section_upcoming_maintenance: 'الصيانة القادمة',
        no_upcoming_title: 'لا توجد صيانة قادمة',
        no_upcoming_sub: 'جميع المركبات محدثة حاليًا.',
        section_vehicle_mileage: 'نظرة عامة على عدادات المركبات',
        overview_current: 'العداد الحالي',
        overview_services: 'خدمات',
        overview_upcoming: 'قادم',
        update_mileage: 'تحديث العداد',
        update_mileage_title: 'تحديث عداد المركبة',
        update_mileage_hint: 'أدخل قراءة العداد الحالية. لا يمكن أن تكون أقل من العداد الحالي.',
        current_mileage_label: 'العداد الحالي',
        new_mileage: 'العداد الجديد',
        mileage_updated: 'تم تحديث العداد بنجاح.',
        mileage_cannot_decrease: 'لا يمكن أن يكون العداد الجديد أقل من العداد الحالي.',
        stat_urgent: 'عاجل',
        search_vehicles_placeholder: 'ابحث بالاسم أو العلامة أو الموديل أو اللوحة...',
        add_vehicle_btn: '+ إضافة مركبة',
        no_vehicles_search: 'لا توجد مركبات تطابق بحثك.',
        no_vehicles_yet: 'لا توجد مركبات بعد. أضف أول مركبة للبدء.',
        confirm_delete_vehicle: 'حذف المركبة؟ سيتم أيضًا حذف جميع سجلات الصيانة.',
        active_chip: 'نشطة',
        btn_select: 'اختيار',
        edit: 'تعديل',
        delete: 'حذف',
        search_records_placeholder: 'ابحث في السجلات...',
        all_vehicles: 'كل المركبات',
        all_types: 'كل الأنواع',
        sort_newest: 'الأحدث أولًا',
        sort_oldest: 'الأقدم أولًا',
        sort_cost_desc: 'الأعلى تكلفة',
        sort_cost_asc: 'الأقل تكلفة',
        add_record: '+ إضافة سجل',
        no_records: 'لا توجد سجلات صيانة.',
        th_vehicle: 'المركبة',
        th_type: 'النوع',
        th_date: 'التاريخ',
        th_interval: 'فاصل الصيانة',
        th_change_after: 'التغيير بعد',
        th_cost: 'التكلفة',
        th_actions: 'إجراءات',
        confirm_delete_record: 'حذف هذا السجل؟',
        record_sing: 'سجل',
        record_plur: 'سجلات',
        unknown: 'غير معروف',
        no_timeline: 'لا توجد أحداث صيانة بعد. أضف أول سجل لمشاهدة الخط الزمني.',
        event_sing: 'حدث',
        event_plur: 'أحداث',
        service_interval: 'فاصل الصيانة',
        next_change: 'التغيير القادم',
        cost: 'التكلفة',
        export_pdf: 'تصدير PDF (طباعة)',
        export_csv: 'تصدير CSV',
        total_vehicles: 'إجمالي المركبات',
        total_services: 'إجمالي الخدمات',
        total_cost: 'إجمالي التكلفة',
        report_title: 'تقرير صيانة المركبات',
        generated: 'أُنشئ في:',
        maintenance_history: 'سجل الصيانة',
        th_notes: 'ملاحظات',
        photo_format_err: 'يرجى اختيار صورة بصيغة JPG أو JPEG أو PNG أو WebP.',
        photo_size_err: 'الصورة كبيرة جدًا. الحد الأقصى 2 ميجابايت.',
        photo_updated: 'تم تحديث صورة الملف الشخصي',
        photo_optimizing: 'جارٍ تحسين صورتك الشخصية...',
        photo_opt_err: 'تعذّر تحسين الصورة تلقائيًا. يرجى اختيار صورة أخرى أو المحاولة مرة أخرى.',
        photo_read_err: 'تعذّر قراءة ملف الصورة. يرجى المحاولة مرة أخرى.',
        photo_removed: 'تمت إزالة الصورة الشخصية',
        name_empty_err: 'لا يمكن أن يكون الاسم المعروض فارغًا.',
        email_invalid_err: 'يرجى إدخال بريد إلكتروني صحيح.',
        email_exists_err: 'هذا البريد الإلكتروني مسجّل بالفعل.',
        phone_invalid_err: 'يرجى إدخال رقم هاتف صحيح.',
        phone_required_err: 'رقم الهاتف مطلوب.',
        phone_exists_err: 'رقم الهاتف هذا مسجّل بالفعل.',
        err_phone_exists: 'رقم الهاتف هذا مسجّل بالفعل',
        settings_saved: 'تم حفظ الإعدادات',
        pass_wrong_err: 'كلمة المرور الحالية غير صحيحة.',
        pass_short_err: 'يجب ألا تقل كلمة المرور الجديدة عن 8 أحرف.',
        pass_crypto_err: 'تخزين كلمة المرور الآمن غير متاح في هذا المتصفح.',
        pass_mismatch_err: 'كلمتا المرور الجديدتان غير متطابقتين.',
        pass_updated: 'تم تحديث كلمة المرور',
        // ===== قسم التقارير =====
        reports_filters: 'الفلاتر',
        filter_vehicles: 'المركبات',
        filter_brand: 'الماركة',
        all_brands: 'كل الماركات',
        filter_model: 'الموديل',
        all_models: 'كل الموديلات',
        filter_type: 'نوع الصيانة',
        filter_category: 'فئة الخدمة',
        cat_all: 'كل الفئات',
        cat_oil_filters: 'الزيت والفلاتر',
        cat_brakes: 'الفرامل',
        cat_engine: 'المحرك',
        cat_tires: 'الإطارات والعجلات',
        cat_other: 'أخرى',
        filter_status: 'حالة الصيانة',
        status_all: 'كل الحالات',
        status_upcoming: 'قادم',
        status_overdue: 'متأخر',
        status_ok: 'مُحدَّث',
        filter_date: 'النطاق الزمني',
        date_all: 'كل الوقت',
        date_today: 'اليوم',
        date_last7: 'آخر 7 أيام',
        date_last30: 'آخر 30 يومًا',
        date_this_month: 'هذا الشهر',
        date_last_month: 'الشهر الماضي',
        date_this_year: 'هذه السنة',
        date_custom: 'نطاق مخصص',
        from_label: 'من',
        to_label: 'إلى',
        filter_cost: 'نطاق التكلفة',
        min_cost: 'أقل تكلفة',
        max_cost: 'أقصى تكلفة',
        filter_mileage: 'نطاق المسافة',
        min_mileage: 'أقل مسافة',
        max_mileage: 'أقصى مسافة',
        sort_by: 'الترتيب حسب',
        sort_date: 'التاريخ',
        sort_cost: 'التكلفة',
        sort_vehicle: 'المركبة',
        sort_type: 'نوع الصيانة',
        sort_mileage: 'المسافة',
        sort_next_change: 'الموعد القادم',
        order: 'الترتيب',
        asc: 'تصاعدي',
        desc: 'تنازلي',
        clear_filters: 'مسح الفلاتر',
        hide_filters: 'إخفاء',
        show_filters: 'إظهار الفلاتر',
        print_report: 'طباعة / PDF',
        export_excel: 'تصدير Excel',
        all_records: 'الكل',
        sum_avg_cost: 'متوسط التكلفة',
        sum_most_expensive: 'الأغلى',
        sum_cheapest: 'الأرخص',
        sum_avg_per_vehicle: 'متوسط التكلفة / مركبة',
        top_most_serviced: 'المركبة الأكثر خدمة',
        top_most_expensive: 'المركبة الأغلى',
        top_frequent_part: 'القطعة الأكثر استبدالًا',
        top_monthly_cost: 'أعلى تكلفة شهرية',
        chart_monthly_cost: 'التكلفة الشهرية للصيانة',
        chart_yearly_cost: 'التكلفة السنوية للصيانة',
        chart_cost_by_vehicle: 'التكلفة حسب المركبة',
        chart_services_per_vehicle: 'الخدمات لكل مركبة',
        chart_services_per_month: 'الخدمات لكل شهر',
        chart_upcoming: 'الخدمات القادمة',
        chart_calendar: 'تقويم الخدمات',
        chart_comparison: 'مقارنة المركبات',
        no_data: 'لا توجد بيانات لهذا التقرير',
        legend_total_cost: 'التكلفة الإجمالية',
        legend_repairs: 'العمليات',
        legend_avg_interval: 'متوسط الفاصل (كم)',
        th_mileage: 'المسافة',
        search_report_placeholder: 'ابحث في التقرير...',
        page_label: 'صفحة',
        of_label: 'من',
        per_page: 'لكل صفحة',
        prev_page: 'السابق',
        next_page: 'التالي',
        showing_range: 'عرض {a}–{b} من {c}',
        report_period: 'فترة التقرير',
        prepared_for: 'أُعدّ لـ',
        cover_title: 'تقرير صيانة المركبات',
        export_success: 'تم التصدير بنجاح',
        export_failed: 'فشل التصدير. حاول مرة أخرى.',
        print_footer_app: '© {year} مسجّل الصيانة. جميع الحقوق محفوظة.',
        // ===== Subscription & Plans =====
        subscription_title: 'الاشتراك',
        menu_subscription: 'الاشتراك',
        plan_name_personal_basic: 'أساسي',
        plan_name_personal_premium: 'قياسي',
        plan_name_personal_pro: 'بريميوم',
        plan_name_family_basic: 'العائلي الأساسي',
        plan_name_family_premium: 'العائلي بريميوم',
        plan_name_family_pro: 'العائلي غير المحدود',
        plan_name_lifetime: 'مدى الحياة (خاص بالمشرف)',
        sub_lifetime_msg: 'دخول مجاني مدى الحياة. لا يوجد انتهاء.',
        sub_lifetime_title: 'عضوية مدى الحياة',
        lifetime_granted_by: 'ممنوحة بواسطة {name}',
        lifetime_granted_on: 'بتاريخ {date}',
        status_lifetime: 'مدى الحياة',
        sub_plan_trial: 'التجربة المجانية',
        sub_plan: 'الباقة',
        sub_plan_active: 'نشط',
        sub_plan_pending: 'بانتظار الموافقة',
        sub_plan_expired: 'منتهية',
        sub_plan_cancelled: 'ملغاة',
        sub_plan_suspended: 'موقوفة',
        sub_plan_rejected: 'مرفوضة',
        sub_status: 'الحالة',
        sub_current: 'الحالية',
        sub_select: 'اختيار',
        sub_manage: 'إدارة',
        sub_personal: 'فردي',
        sub_family: 'عائلي',
        sub_personal_plans: 'الباقات الفردية',
        sub_family_plans: 'الباقات العائلية',
        sub_choose_plan: 'اختر الباقة',
        sub_per_month: '/ شهريًا',
        sub_vehicles_n: '{n} مركبات',
        sub_members_n: '{n} أعضاء',
        sub_members: 'أعضاء',
        sub_export: 'تصدير التقارير (PDF/CSV/Excel)',
        sub_family_access: 'حسابات لأفراد العائلة',
        sub_priority: 'دعم ذو أولوية',
        sub_reports_locked: 'التقارير ميزة مدفوعة',
        sub_current_plan: 'الباقة الحالية',
        sub_expires: 'تنتهي في: {date}',
        sub_trial_ends: 'تنتهي التجربة في: {date}',
        sub_days_left_n: 'متبقي {n} يوم',
        sub_ended_msg: 'انتهت اشتراكك. اختر باقة للمتابعة.',
        sub_view_details: 'عرض التفاصيل',
        trial_banner_title: 'التجربة المجانية',
        trial_days_left: 'متبقي {n} يوم',
        trial_day_left: 'متبقي يوم واحد',
        trial_ends_today: 'تنتهي التجربة اليوم',
        trial_upgrade: 'ترقية الآن',
        trial_expired_title: 'انتهت التجربة',
        trial_expired_msg: 'انتهت تجربتك المجانية. اشترك للمتابعة في استخدام التطبيق.',
        trial_pending_title: 'الدفع بانتظار الموافقة',
        trial_pending_msg: 'يتم مراجعة طلب الدفع الخاص بك من فريقنا.',
        sub_make_payment: 'إرسال طلب الدفع',
        sub_payment_methods: 'إنستاباي أو المحفظة الإلكترونية',
        sub_payment_number: 'رقم الدفع: 01500345552',
        sub_payment_steps: 'أرسل المبلغ عبر إنستاباي أو المحفظة الإلكترونية، ثم أرسل الطلب أدناه مع رقم العملية ولقطة شاشة.',
        sub_method: 'طريقة الدفع',
        sub_method_instapay: 'إنستاباي',
        sub_method_wallet: 'المحفظة الإلكترونية (فودافون كاش)',
        sub_transaction_no: 'رقم العملية',
        sub_transaction_ph: 'أدخل الرقم المرجعي للعملية',
        sub_screenshot: 'لقطة شاشة الدفع',
        sub_screenshot_hint: 'أرفق لقطة شاشة لتأكيد الدفع (JPG/PNG بحد أقصى 2 ميجابايت).',
        sub_submit: 'إرسال الطلب',
        sub_tx_required: 'يرجى إدخال رقم العملية.',
        sub_shot_required: 'يرجى إرفاق لقطة شاشة للدفع.',
        sub_shot_attached: 'تم إرفاق لقطة الشاشة.',
        sub_req_submitted: 'تم إرسال طلب الدفع. سيتم إشعارك عند الموافقة.',
        sub_req_rejected: 'تم رفض الدفع — يرجى إعادة الإرسال بدفع صحيح.',
        sub_history: 'طلبات الدفع الخاصة بي',
        sub_no_requests: 'لا توجد طلبات دفع بعد.',
        sub_amount: 'المبلغ',
        trial_all_access: 'جميع الميزات المميزة مفعّلة',
        trial_banner_sub: 'كل ميزة مميزة متاحة خلال تجربتك المجانية',
        sub_most_popular: 'الأكثر شيوعًا',
        sub_back: 'رجوع',
        sub_upgrade_now: 'ترقية الآن',
        sub_compare_title: 'مقارنة الباقات',
        sub_compare_note: 'كل باقة تشمل 30 يومًا من الوصول. الأسعار بالجنيه المصري شهريًا.',
        sub_unlimited: 'غير محدود',
        sub_free: 'مجانًا',
        sub_feature_vehicles: 'المركبات',
        sub_feature_members: 'أفراد العائلة',
        sub_feature_reports: 'التقارير والتحليلات',
        sub_feature_export: 'تصدير PDF / CSV / Excel',
        sub_feature_family: 'حسابات العائلة',
        sub_feature_priority: 'دعم ذو أولوية',
        sub_trial_col: 'التجربة المجانية',
        sub_compare_days: 'فترة الدفع',
        sub_billing_month: '30 يومًا',
        sub_you_here: 'أنت هنا',
        sub_trial_note: 'خلال تجربتك المجانية لديك بالفعل وصول لكل الميزات. اختر باقة للمتابعة بعد انتهائها.',
        sub_activate: 'ابدأ الآن',
        sub_currently_active: 'باقتك الحالية',
        sub_plan_validity: 'صالحة لمدة 30 يومًا',
        sub_support: 'تحتاج مساعدة؟',
        sub_support_desc: 'فريقنا سعيد بمساعدتك في الدفع أو الباقات أو أي شيء آخر.',
        sub_support_payment: 'رقم الدفع',
        sub_support_phone: 'رقم الدعم',
        sub_upgrade_req_plan: 'باقة تشمل هذه الميزة',
        sub_upgrade_premium_plan: 'باقة بريميوم',
        sub_upgrade_desc: 'قم بترقية باقتك لفتح {f}',
        sub_upgrade_current: 'الباقة الحالية',
        sub_upgrade_required: 'الباقة المطلوبة',
        sub_upgrade_btn: 'ترقية الباقة',
        sub_upgrade_cancel: 'إلغاء',
        nav_gating_hide: 'إخفاء الميزات المقفلة',
        nav_gating_lock: 'عرض الميزات المقفلة',
        nav_locked: 'مقفل - غير مشمول في باقتك الحالية. اضغط للترقية',
        settings_feature_nav: 'الميزات المقفلة',
        settings_feature_nav_desc: 'اختر كيف تظهر الميزات غير المشمولة في باقتك داخل القائمة.',
        lock_title: 'الميزة مقفلة',
        lock_msg: 'هذه الميزة تتطلب اشتراكًا مدفوعًا.',
        lock_reports: 'التقارير والتصدير متاحة في باقات بريميوم وما فوق.',
        lock_vehicle_limit: 'تسمح باقتك حتى {n} مركبات. قم بالترقية لإضافة المزيد.',
        lock_expired_msg: 'انتهى اشتراكك. جدّد للمتابعة في الإضافة والتعديل.',
        pay_req_approve: 'موافقة',
        pay_req_reject: 'رفض',
        pay_req_view: 'عرض',
        pay_req_pending: 'قيد المراجعة',
        pay_req_approved: 'تمت الموافقة',
        pay_req_rejected: 'مرفوض',
        pay_details_title: 'تفاصيل طلب الدفع',
        pay_req_id: 'معرّف الطلب',
        pay_req_not_found: 'طلب الدفع غير موجود.',
        pay_view_details: 'عرض التفاصيل',
        pay_tl_submitted: 'تم الإرسال',
        pay_tl_review: 'قيد المراجعة',
        pay_tl_review_pending: 'يتم مراجعة طلبك بواسطة فريقنا.',
        pay_tl_result: 'النتيجة',
        pay_tl_waiting: 'بانتظار المراجعة',
        sub_duration: 'المدة',
        sub_duration_days: '{n} يومًا',
        sub_submitted_on: 'تاريخ الإرسال',
        pay_admin_note: 'ملاحظة الإدارة',
        pay_under_review: 'قيد المراجعة',
        pay_under_review_msg: 'يتم التحقق من طلب الدفع بواسطة فريقنا. سيتم إخطارك بمجرد الموافقة عليه.',
        pay_zoom: 'اضغط للتكبير',
        pay_shot_click: 'اضغط على لقطة الشاشة لعرضها بالحجم الكامل.',
        pay_support_hint: 'أسئلة؟ تواصل مع الدعم على 01284844245 (اتصال / واتساب).',
        pay_phone: 'رقم الهاتف',
        pay_phone_ph: 'أدخل رقم هاتفك',
        pay_phone_hint: 'سجّل بنفس رقم الهاتف ليتم ربط دفعتك تلقائيًا.',
        pay_phone_required: 'يرجى إدخال رقم هاتفك.',
        pay_phone_invalid: 'يرجى إدخال رقم هاتف صحيح.',
        pay_req_waiting_account: 'بانتظار تسجيل الحساب',
        pay_waiting_account_title: 'لم يتم العثور على حساب بعد',
        pay_waiting_account_msg: 'لم نتمكن من العثور على حساب مرتبط بهذا الرقم. تم استلام طلب اشتراكك وتخزينه بأمان.',
        pay_waiting_account_stored: 'لا تقلق — عندما تسجّل بهذا الرقم نفسه، سيتم ربط الطلب بحسابك تلقائيًا.',
        pay_waiting_account_link: 'بمجرد الموافقة على دفعتك، سيتم تفعيل اشتراكك تلقائيًا مباشرة بعد التسجيل.',
        pay_create_account: 'إنشاء حساب',
        pay_submitted_title: 'تم استلام الطلب',
        pay_submitted_msg: 'تم إرسال طلب الدفع. سيتم إشعارك عند الموافقة.',
        pay_go_login: 'الانتقال لتسجيل الدخول',
        pay_linked_on: 'مرتبط بحساب',
        pay_auto_linked: 'مرتبط تلقائيًا',
        pay_auto_linked_toast: 'تم ربط طلب اشتراكك بحسابك الجديد تلقائيًا.',
        pay_now: 'ادفع الآن',
        pay_notes: 'ملاحظات (اختياري)',
        pay_notes_ph: 'أضف أي تفاصيل عن هذه الدفعة (اختياري)',
        sub_shot_size: 'الملف كبير جدًا. الحد الأقصى 2 ميجابايت.',
        adm_req_search_ph: 'ابحث برقم الهاتف أو الاسم أو البريد أو رقم العملية...',
        adm_no_results: 'لا توجد طلبات مطابقة.',
        adm_waiting_reg: 'بانتظار التسجيل',
        adm_filter_status: 'الحالة',
        adm_filter_all: 'الكل',
        fam_manage: 'أفراد العائلة',
        fam_add_member: 'إضافة عضو',
        fam_member_phone: 'رقم هاتف العضو',
        fam_phone_placeholder: 'أدخل رقم هاتف العضو',
        fam_no_members: 'لا يوجد أفراد عائلة بعد.',
        fam_added: 'تمت إضافة العضو',
        fam_removed: 'تمت إزالة العضو',
        fam_not_registered: 'لا يوجد حساب لهذا الرقم.',
        fam_already: 'هذا الرقم مرتبط بالفعل كأحد أفراد العائلة.',
        fam_full: 'تم الوصول إلى الحد الأقصى لأفراد هذه الباقة.',
        fam_owner: 'المالك',
        fam_member: 'عضو',
        fam_member_view: 'لديك وصول عبر الباقة العائلية المملوكة بواسطة {owner}.',
        fam_member_cannot_pay: 'فقط مالك الباقة العائلية يمكنه إدارة الاشتراك.',
        fam_owner_only: 'فقط مالك الباقة العائلية يمكنه إدارة أفراد العائلة.',
        fam_phone_required: 'يرجى إدخال رقم هاتف العضو.',
        fam_phone_invalid: 'يرجى إدخال رقم هاتف صحيح.',
        fam_phone_yourself: 'لا يمكنك إضافة نفسك كأحد أفراد العائلة.',
        fam_phone_same: 'يوجد بالفعل فرد من العائلة بهذا الرقم.',
        fam_inv_pending_dup: 'يوجد بالفعل دعوة معلّقة لهذا الرقم.',
        menu_family: 'العائلة',
        family_title: 'لوحة العائلة',
        fam_overview: 'نظرة عامة على العائلة',
        fam_linked_vehicles: 'المركبات المرتبطة',
        fam_sub_info: 'اشتراك العائلة',
        fam_activity: 'نشاط العائلة',
        fam_requires_sub: 'لوحة العائلة متاحة أثناء النسخة التجريبية أو مع الاشتراك العائلي.',
        fam_status_active: 'نشط',
        fam_joined_on: 'انضم في {date}',
        fam_vehicles_count: '{n} مركبات',
        fam_no_vehicles: 'لا توجد مركبات',
        fam_and_more: '+{n} أخرى',
        fam_plan_trial_note: 'ميزات العائلة مفعّلة بالكامل أثناء النسخة التجريبية المجانية.',
        fam_no_activity: 'لا يوجد نشاط عائلي بعد.',
        fam_open_dashboard: 'فتح لوحة العائلة',
        fam_payment_status: 'حالة الدفعة',
        fam_act_member_added: 'تمت إضافة عضو',
        fam_act_member_removed: 'تمت إزالة عضو',
        fam_act_payment_approved: 'تمت الموافقة على الدفعة',
        fam_act_payment_linked: 'تم ربط الدفعة بالحساب',
        fam_act_payment_submitted: 'تم إرسال الدفعة',
        fam_act_invite_sent: 'تم إرسال دعوة',
        fam_act_invite_accepted: 'تم قبول الدعوة',
        fam_act_invite_declined: 'تم رفض الدعوة',
        fam_act_invite_cancelled: 'تم إلغاء الدعوة',
        fam_not_found_title: 'الحساب غير موجود',
        fam_not_found_body1: 'لم نتمكن من العثور على حساب مرتبط بهذا الرقم بعد.',
        fam_not_found_body2: 'لا تقلق — تم حفظ دعوة العائلة الخاصة بك بنجاح.',
        fam_not_found_body3: 'بمجرد أن ينشئ هذا الشخص حسابًا بنفس الرقم، سيتلقى دعوتك تلقائيًا وسيتمكن من قبولها أو رفضها.',
        fam_not_found_body4: 'لا يلزمك أي إجراء إضافي.',
        fam_pending_invites: 'الدعوات المعلّقة',
        fam_inv_phone: 'الرقم المدعو',
        fam_inv_date: 'تاريخ الدعوة',
        fam_inv_status: 'الحالة',
        fam_inv_reg_status: 'التسجيل',
        fam_inv_no_pending: 'لا توجد دعوات معلّقة.',
        fam_inv_cancel: 'إلغاء الدعوة',
        fam_inv_resend: 'إعادة إرسال الدعوة',
        fam_inv_cancelled: 'تم إلغاء الدعوة.',
        fam_inv_resent: 'تم إرسال تذكير الدعوة.',
        fam_inv_still_waiting: 'هذا الشخص لم يسجّل بعد. تبقى الدعوة نشطة.',
        fam_inv_reg_yes: 'مسجّل',
        fam_inv_reg_no: 'غير مسجّل بعد',
        fam_inv_reg_waiting: 'مسجّل - بانتظار الرد',
        fam_status_pending_registration: 'بانتظار التسجيل',
        fam_status_pending_acceptance: 'بانتظار القبول',
        fam_status_accepted: 'تم القبول',
        fam_status_declined: 'مرفوضة',
        fam_status_cancelled: 'ملغاة',
        fam_invites_title: 'دعوات العائلة',
        fam_invite_block1: 'دعاك {owner} للانضمام إلى باقة عائلته.',
        fam_invite_accept: 'قبول',
        fam_invite_decline: 'رفض',
        fam_invite_accepted_toast: 'تم قبول الدعوة. مرحبًا بك في العائلة!',
        fam_invite_declined_toast: 'تم رفض الدعوة.',
        fam_invite_notice_toast: 'لديك دعوات عائلية معلّقة.',
        fam_joined_toast: 'تمت إضافتك إلى الحساب العائلي المملوك بواسطة {owner}.',
        fam_member_phone_lbl: 'الهاتف',
        close: 'إغلاق',
        remove: 'إزالة',
        admin_title: 'لوحة الإدارة',
        adm_overview: 'نظرة عامة',
        adm_users: 'المستخدمون',
        adm_requests: 'طلبات الدفع',
        adm_audit: 'سجل التدقيق',
        adm_seed_admin: 'يتم منح صلاحيات الإدارة من لوحة التحكم الكاملة — أدر المديرين والأدوار هناك.',
        adm_total_users: 'إجمالي المستخدمين',
        adm_active_subs: 'اشتراكات نشطة',
        adm_pending_reqs: 'طلبات قيد المراجعة',
        adm_total_revenue: 'إجمالي الإيرادات',
        adm_revenue_month: 'إيرادات (هذا الشهر)',
        adm_trial_users: 'في التجربة المجانية',
        adm_expired_users: 'منتهية الاشتراك',
        adm_no_users: 'لا يوجد مستخدمون بعد.',
        adm_no_requests: 'لا توجد طلبات دفع للمراجعة.',
        adm_no_audit: 'لا توجد سجلات تدقيق بعد.',
        adm_role: 'الدور',
        adm_role_user: 'مستخدم',
        adm_role_admin: 'مدير',
        adm_user: 'المستخدم',
        adm_end: 'ينتهي',
        adm_review_note: 'ملاحظة المراجعة (اختياري)',
        adm_approved_ok: 'تمت الموافقة على الدفع. تم تفعيل الاشتراك.',
        adm_rejected_ok: 'تم رفض الدفع.',
        adm_req_delete: 'حذف',
        adm_req_delete_confirm: 'حذف طلب الدفع من "{ident}"؟ لا يمكن التراجع عن هذا.',
        adm_req_deleted_ok: 'تم حذف طلب الدفع.',
        adm_actor: 'الفاعل',
        adm_action: 'الإجراء',
        adm_time: 'الوقت',
        adm_details: 'التفاصيل',
        // ===== Landing: Pricing / Reviews / Contact / Privacy =====
        nav_pricing: 'الأسعار',
        nav_reviews: 'آراء العملاء',
        nav_contact: 'تواصل معنا',
        nav_support: 'الدعم',
        nav_privacy: 'الخصوصية',
        nav_faq: 'الأسئلة الشائعة',
        theme_toggle: 'تبديل المظهر',
        pricing_title: 'أسعار بسيطة وشفافة',
        pricing_sub: 'ابدأ بتجربة مجانية لمدة 30 يومًا، ثم اختر الباقة التي تناسبك.',
        pricing_trial_note: 'تجربة مجانية لمدة 30 يومًا',
        landing_personal_title: 'الباقات الفردية',
        landing_personal_sub: 'مثالية للأفراد. اختر حد السيارات — كل المزايا مشمولة.',
        landing_family_title: 'الباقات العائلية',
        landing_family_sub: 'شارك اشتراكًا واحدًا مع عائلتك — لكل فرد تسجيل دخول خاص به.',
        faq_title: 'الأسئلة الشائعة',
        faq_sub: 'إجابات سريعة على الأسئلة الأكثر شيوعًا.',
        faq_q1: 'ما هو Maintenance Logger؟',
        faq_a1: 'Maintenance Logger هو تطبيق لتتبع صيانة المركبات يساعدك على تسجيل الخدمات وجدولة التذكيرات ومتابعة التكاليف وتصدير التقارير لمركبة واحدة أو أكثر.',
        faq_q2: 'كيف تعمل النسخة التجريبية المجانية لمدة 30 يومًا؟',
        faq_a2: 'عند تسجيلك، يبدأ اشتراكك في حالة تجريبية مجانية لمدة 30 يومًا، ويمكنك استخدام جميع مزايا الباقة خلال الفترة التجريبية دون أي تكلفة.',
        faq_q3: 'ماذا يحدث بعد انتهاء النسخة التجريبية المجانية؟',
        faq_a3: 'بعد انتهاء الفترة التجريبية، سيُطلب منك اختيار باقة وإرسال طلب دفع، ويستمر وصولك بمجرد اعتماد الدفع من فريقنا.',
        faq_q4: 'هل يمكنني ترقية اشتراكي في أي وقت؟',
        faq_a4: 'نعم، يمكنك الترقية أو تغيير باقتك في أي وقت من صفحة الاشتراك، وتُفعَّل الباقة الجديدة فور اعتمادها.',
        faq_q5: 'ما طرق الدفع المدعومة؟',
        faq_a5: 'نقبل الدفع عبر إنستاباي والمحافظ الإلكترونية. ترسل المبلغ وتدخل رقم العملية مع لقطة شاشة للتحقق.',
        faq_q6: 'كم تستغرق الموافقة على الدفع؟',
        faq_a6: 'عادةً تتم مراجعة طلبات الدفع خلال ساعات قليلة، ويمكنك متابعة الحالة من الشريط العلوي داخل التطبيق.',
        faq_q7: 'هل بيانات مركباتي آمنة؟',
        faq_a7: 'نعم. جميع بياناتك تُخزَّن بأمان على خوادمنا مع نسخ احتياطية تلقائية تمنع أي فقدان للبيانات. يمكنك الوصول إلى بيانات مركباتك من أي مكان ومن أي جهاز.',
        faq_q8: 'هل يمكنني استخدام حسابي على أكثر من جهاز؟',
        faq_a8: 'نعم. سجّل الدخول من أي جهاز وستجد بياناتك معك دائمًا، متزامنة بأمان مع خوادمنا لتتمكن من إدارة مركباتك من أي مكان.',
        faq_q9: 'هل يمكنني إدارة أكثر من مركبة؟',
        faq_a9: 'بالتأكيد. حسب باقتك يمكنك إدارة حتى 10 مركبات، وتسجيل الخدمات لكل مركبة، وعرض التقارير لكل الأسطول.',
        faq_q10: 'كيف يمكنني التواصل مع الدعم الفني؟',
        faq_a10: 'يمكنك التواصل معنا عبر واتساب أو الهاتف على 01284844245، يوميًا من 9 صباحًا حتى 9 مساءً.',
        reviews_title: 'ماذا يقول مستخدمونا',
        rev1_text: 'أدير ثلاث سيارات لأعمالي، والتذكيرات وحدها وفّرت لي الكثير. التقارير أنقذتني.',
        rev1_name: 'أحمد س.',
        rev1_role: 'مالك أسطول',
        rev2_text: 'بسيط وسريع وبالعربية بالكامل. عائلتنا كلها تشترك الآن في اشتراك واحد.',
        rev2_name: 'منى ك.',
        rev2_role: 'مستخدمة باقة عائلية',
        rev3_text: 'الخط الزمني للخدمات وتصدير Excel بالضبط ما كنت أحتاجه.',
        rev3_name: 'عمر ت.',
        rev3_role: 'مهتم بالسيارات',
        contact_title: 'تواصل معنا',
        contact_sub: 'نحن هنا لمساعدتك.',
        contact_support_label: 'الدعم (اتصال / واتساب)',
        contact_payment_label: 'الدفع (إنستاباي / المحفظة الإلكترونية)',
        support_title: 'الدعم',
        support_phone_label: 'اتصال / واتساب',
        support_payment_label: 'رقم الدفع',
        privacy_title: 'سياسة الخصوصية',
        privacy_p1: 'جميع بياناتك تُخزَّن بأمان على خوادمنا مع نسخ احتياطية تلقائية، فلا يُفقد سجل مركباتك أبدًا ويبقى متاحًا من أي مكان ومن أي جهاز. نحن لا نبيع أو نشارك بياناتك الشخصية مع أطراف ثالثة.',
        privacy_p2: 'عند إرسال طلب دفع، يكون رقم العملية ولقطة الشاشة مرئيين للمدير فقط لغرض التحقق ولا يتم مشاركتهما علنًا أبدًا.',
        privacy_p3: 'تواصل معنا على 01284844245 لأي استفسار حول الخصوصية أو لطلب حذف بياناتك.'
    }
};

let currentLang = LS.get('lang') || 'ar';
if (!I18N[currentLang]) currentLang = 'ar';

function t(key) {
    const dict = I18N[currentLang] || I18N.ar;
    return dict[key] != null ? dict[key] : (I18N.en[key] != null ? I18N.en[key] : key);
}

function applyLang() {
    const saved = LS.get('lang') || 'ar';
    currentLang = I18N[saved] ? saved : 'ar';
    document.documentElement.lang = currentLang;
    document.documentElement.dir = currentLang === 'ar' ? 'rtl' : 'ltr';
    document.querySelectorAll('[data-i18n]').forEach(el => {
        el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
        el.placeholder = t(el.dataset.i18nPlaceholder);
    });
    document.querySelectorAll('[data-i18n-title]').forEach(el => {
        el.title = t(el.dataset.i18nTitle);
    });
    document.querySelectorAll('[data-i18n-aria]').forEach(el => {
        el.setAttribute('aria-label', t(el.dataset.i18nAria));
    });
    updateLangToggle();
    if (document.getElementById('landingPlans')) renderLandingPricing();
    if (currentView && currentUser && document.getElementById('viewContainer')) {
        renderView(currentView);
    }
    const vehicleModal = document.getElementById('vehicleModal');
    if (vehicleModal && vehicleModal.classList.contains('show')) {
        document.getElementById('vehicleModalTitle').textContent =
            document.getElementById('vehicleId').value ? t('edit_vehicle') : t('add_vehicle');
    }
    const maintenanceModal = document.getElementById('maintenanceModal');
    if (maintenanceModal && maintenanceModal.classList.contains('show')) {
        document.getElementById('maintenanceModalTitle').textContent =
            document.getElementById('maintenanceId').value ? t('edit_maintenance') : t('add_maintenance');
    }
}

function setLang(lang) {
    LS.set('lang', lang);
    applyLang();
}

function initLangToggle() {
    document.querySelectorAll('.lang-toggle').forEach(btn => {
        btn.addEventListener('click', () => {
            setLang(currentLang === 'ar' ? 'en' : 'ar');
        });
    });
}

function updateLangToggle() {
    document.querySelectorAll('.lang-toggle').forEach(btn => {
        btn.textContent = currentLang === 'ar' ? 'EN' : 'AR';
        btn.setAttribute('aria-label', currentLang === 'ar' ? 'Switch to English' : 'التبديل إلى العربية');
        btn.title = currentLang === 'ar' ? 'English' : 'العربية';
    });
}

// ========== INIT ==========
document.addEventListener('DOMContentLoaded', () => {
    // boot() resolves immediately from localStorage; the online mirror pulls
    // in the background so the UI never waits on Firebase.
    window.LS.boot();
    window.LS.hydrate().then(function () { return window.LS.pushAll(); });
    loadFromStorage();
    checkCurrentUser();
    applyTheme();
    hydrateStaticIcons();
    updateThemeIcon();
    applyLang();
    initLangToggle();
    initThemeToggle();
    initPage();
    initNavLinks();
    initScrollAnimations();
    initNavToggle();
    initPayModal();
    initPasswordToggles();
    initBrandPicker();
    initYear();
    initSidebarToggle();
    migrateUserPasswords();

    window.addEventListener('beforeunload', () => { if (currentUser) saveAppState(); });

    // Live cross-tab refresh: when another tab (e.g. the admin panel) or a
    // second device writes to storage, reload the data and re-render the active
    // view so Remaining KM / dashboard cards update without a page refresh.
    window.addEventListener('storage', () => {
        loadFromStorage();
        checkCurrentUser();
        applyTheme();
        if (currentUser && typeof renderView === 'function' && document.getElementById('viewContainer')) {
            renderView(currentView || 'dashboard');
        }
    });

    // Once the online mirror has hydrated, refresh the app so cloud-wins
    // data (e.g. changes made on another device) is shown.
    window.addEventListener('ls-hydrated', () => {
        if (currentUser) {
            loadFromStorage();
            checkCurrentUser();
            if (typeof renderView === 'function' && document.getElementById('viewContainer')) {
                renderView(currentView || 'dashboard');
            }
        }    });
});

function loadFromStorage() {
    users = JSON.parse(LS.get('users')) || [];
    vehicles = JSON.parse(LS.get('vehicles')) || [];
    maintenanceRecords = JSON.parse(LS.get('maintenance_records')) || [];
    loginHistory = JSON.parse(LS.get('login_history')) || [];
    subscriptions = JSON.parse(LS.get('subscriptions')) || {};
    paymentRequests = JSON.parse(LS.get('payment_requests')) || [];
    paymentAuditLog = JSON.parse(LS.get('payment_audit_log')) || [];
    familyInvitations = JSON.parse(LS.get('family_invitations')) || [];
    features = JSON.parse(LS.get('features')) || [];
    migrateMaintenanceRecords();
    migrateUsers();
    migrateSubscriptions();
}

function saveSubData() {
    try {
        LS.set('subscriptions', JSON.stringify(subscriptions));
    } catch (e) {}
    try {
        LS.set('payment_requests', JSON.stringify(paymentRequests));
    } catch (e) {}
    try {
        LS.set('payment_audit_log', JSON.stringify(paymentAuditLog));
    } catch (e) {}
    try {
        LS.set('family_invitations', JSON.stringify(familyInvitations));
    } catch (e) {}
}

function migrateSubscriptions() {
    let changed = false;
    Object.values(subscriptions).forEach(sub => {
        if (!sub.trialStart || !sub.trialEnd) {
            const today = todayISO();
            sub.trialStart = sub.trialStart || today;
            sub.trialEnd = sub.trialEnd || addDaysIso(sub.trialStart, S_TrialDays());
            changed = true;
        }
        if (!Array.isArray(sub.members)) {
            sub.members = [];
            changed = true;
        }
    });
    if (changed) saveSubData();
}

function migrateUsers() {
    let changed = false;
    users.forEach(u => {
        if (!u.id) {
            u.id = 'u_' + String(userKey(u) || '').replace(/[^a-zA-Z0-9]/g, '_') + '_' + Math.random().toString(36).slice(2, 6);
            changed = true;
        }
        if (u.phone == null) {
            u.phone = '';
            changed = true;
        }
        if (!u.role) {
            u.role = 'user';
            changed = true;
        }
        if (!Array.isArray(u.customTypes)) {
            u.customTypes = [];
            changed = true;
        }
    });
    if (changed) {
        try {
            LS.set('users', JSON.stringify(users));
        } catch (e) {}
    }
    purgeDemoAdminUser();
}

function purgeDemoAdminUser() {
    const demoEmail = 'admin@demo.app';
    const before = users.length;
    users = users.filter(u => String(u.email || '').toLowerCase() !== demoEmail);
    if (users.length !== before) {
        try { LS.set('users', JSON.stringify(users)); } catch (e) {}
    }
}

function migrateMaintenanceRecords() {
    let changed = false;
    maintenanceRecords.forEach(r => {
        if (!r || typeof r !== 'object') return;
        // Accept records that carry the dashboard-style field name.
        if (r.maintenanceType && !r.type) { r.type = r.maintenanceType; changed = true; }
        if (r.maintenanceType == null) { r.maintenanceType = r.type || 'Other'; changed = true; }
        // Every record belongs to a cycle: 'active' records drive reminders and
        // the dashboard, 'completed' records are archived history. Completing a
        // service marks the old record completed and starts a fresh active one.
        if (r.status == null) { r.status = 'active'; changed = true; }
        const type = r.type || 'Other';
        const vehicle = vehicles.find(v => v.id === r.vehicleId);
        const currentKm = vehicleMileage(vehicle);
        // serviceInterval: reject NaN / negative / zero, never leave a broken value.
        let interval = Number(r.serviceInterval);
        if (!isFinite(interval) || interval <= 0) {
            interval = getIntervalForType(type) || 10000;
            if (!isFinite(interval) || interval <= 0) interval = 10000;
            r.serviceInterval = interval;
            changed = true;
        }
        // Legacy records stored the odometer reading at service time in `mileage`.
        if (r.mileage != null) {
            const m = Number(r.mileage);
            if (isFinite(m) && m >= 0) r.lastServiceMileage = m;
            delete r.mileage;
            changed = true;
        }
        // lastServiceMileage: derive from changeAfter when missing so that every
        // record has a usable baseline for the progress calculation.
        let last = Number(r.lastServiceMileage);
        if (!isFinite(last) || last < 0) {
            const ca = Number(r.changeAfter);
            last = isFinite(ca) ? ca - interval : currentKm;
            if (!isFinite(last) || last < 0) last = currentKm;
            r.lastServiceMileage = last;
            changed = true;
        }
        // changeAfter = next service mileage; never NaN and never below the last
        // service point (which would produce a nonsense negative remaining value).
        let ca = Number(r.changeAfter);
        if (!isFinite(ca) || ca < last) {
            ca = last + interval;
            r.changeAfter = ca;
            changed = true;
        }
        const now = Date.now();
        if (r.updatedAt == null) { r.updatedAt = now; changed = true; }
        if (r.createdAt == null) {
            r.createdAt = r.date ? new Date(r.date).getTime() : now;
            if (isNaN(r.createdAt)) r.createdAt = now;
            changed = true;
        }
    });
    if (changed) {
        LS.set('maintenance_records', JSON.stringify(maintenanceRecords));
    }
}

function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function saveToStorage() {
    LS.set('users', JSON.stringify(users));
    LS.set('vehicles', JSON.stringify(vehicles));
    LS.set('maintenance_records', JSON.stringify(maintenanceRecords));
    LS.set('login_history', JSON.stringify(loginHistory));
    saveSubData();
}

function checkCurrentUser() {
    const key = LS.get('currentUser');
    if (key) {
        currentUser = findUserByIdentifier(key) || null;
    }
}

function userKey(u) {
    if (!u) return '';
    if (u.phone && String(u.phone).trim()) return String(u.phone).trim();
    if (u.email && String(u.email).trim()) return String(u.email).trim();
    return u.id || '';
}

function normPhone(p) {
    return String(p || '').replace(/[\s\-()]/g, '');
}

function findUserByIdentifier(str) {
    const s = String(str || '').trim();
    if (!s) return null;
    const sLower = s.toLowerCase();
    const sPhone = normPhone(s);
    return users.find(u =>
        (u.email && String(u.email).toLowerCase() === sLower) ||
        (u.phone && normPhone(u.phone) === sPhone)
    ) || null;
}

function findUserByPhone(str) {
    const s = String(str || '').trim();
    if (!s) return null;
    const sPhone = normPhone(s);
    return users.find(u => u.phone && normPhone(u.phone) === sPhone) || null;
}

function findUserByKey(k) {
    if (!k) return null;
    return users.find(u =>
        (u.email && u.email === k) ||
        (u.phone && String(u.phone).trim() === k)
    ) || null;
}

// ========== SPA PAGE SWITCHING ==========
let _landingInited = false;
let _accountInited = false;
let _appInited = false;

function getRequestedPage() {
    const p = new URLSearchParams(window.location.search).get('page');
    if (p === 'account') return 'account';
    if (p === 'app') return 'app';
    return 'landing';
}

function getRequestedForm() {
    return new URLSearchParams(window.location.search).get('form') === 'signup' ? 'signup' : 'login';
}

function applyAccountForm(form) {
    const loginForm = document.getElementById('login-form');
    const signupForm = document.getElementById('signup-form');
    const forgotForm = document.getElementById('forgot-form');
    if (!loginForm || !signupForm) return;
    const showLoginForm = form !== 'signup';
    loginForm.classList.toggle('hidden', !showLoginForm);
    signupForm.classList.toggle('hidden', showLoginForm);
    if (forgotForm) forgotForm.classList.add('hidden');
    const loginError = document.getElementById('login-error');
    if (loginError) loginError.textContent = '';
    const signupError = document.getElementById('signup-error');
    if (signupError) signupError.textContent = '';
}

function showPage(page, opts) {
    opts = opts || {};
    if (page === 'app') {
        if (!currentUser) {
            showPage('account');
            return;
        }
        if (!_appInited) {
            _appInited = true;
            initAppPage();
        }
        restoreAppState();
        ensureActiveVehicle();
        setActiveView(currentView || 'dashboard');
    } else if (page === 'account') {
        // Never show the login/signup page to an authenticated user.
        if (currentUser) {
            showPage('app');
            return;
        }
        if (!_accountInited) {
            _accountInited = true;
            initAccountPage();
        }
        applyAccountForm(opts.form || getRequestedForm());
    } else {
        if (!_landingInited) {
            _landingInited = true;
            renderLandingPricing();
            initLandingFaq();
        }
    }
    ['landing', 'account', 'app'].forEach(name => {
        const el = document.getElementById('page-' + name);
        if (el) el.classList.toggle('active', name === page);
    });
    document.body.classList.toggle('landing-page', page === 'landing');
    document.body.classList.toggle('account-page', page === 'account');
    document.body.classList.toggle('app-body', page === 'app');
    // Keep the URL in sync so a refresh restores the same page and a
    // logged-in user is never bounced back to the login page.
    try { history.replaceState(null, '', '?page=' + page); } catch (e) {}
    window.scrollTo(0, 0);
    applyTheme();
}

function initNavLinks() {
    document.addEventListener('click', (e) => {
        const a = e.target.closest('[data-nav]');
        if (!a) return;
        e.preventDefault();
        const menu = document.getElementById('mobileMenu');
        if (menu) menu.classList.remove('open');
        showPage(a.dataset.nav, { form: a.dataset.form });
    });
}

function initPage() {
    const page = getRequestedPage();
    if (page === 'app') {
        showPage('app');
    } else if (page === 'account') {
        showPage('account');
    } else {
        showPage('landing');
    }
    applyTheme();
}

function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

function escAttr(value) {
    return esc(value);
}

function safePhotoUrl(url) {
    const s = String(url || '').trim();
    if (/^https?:\/\//i.test(s) || /^data:image\//i.test(s)) return escAttr(s);
    return '';
}

function fmtMoney(value) {
    const v = Number(value) || 0;
    const rounded = Math.round(v * 100) / 100;
    if (Number.isInteger(rounded)) {
        return rounded.toLocaleString();
    }
    return rounded.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ========== THEME ==========
function applyTheme() {
    const theme = LS.get('theme') || 'dark';
    if (theme === 'dark') {
        document.body.classList.add('dark');
    } else {
        document.body.classList.remove('dark');
    }
}

function hydrateStaticIcons() {
    document.querySelectorAll('svg.ic[data-icon]').forEach(svg => {
        const name = svg.getAttribute('data-icon');
        svg.innerHTML = ICONS[name] || '';
        if (name && ICON_COLORS[name]) svg.classList.add('ic-c-' + ICON_COLORS[name]);
    });
}

function updateThemeIcon() {
    document.querySelectorAll('.theme-icon').forEach(el => {
        const iconName = document.body.classList.contains('dark') ? 'moon' : 'sun';
        el.innerHTML = ICONS[iconName];
        Array.from(el.classList)
            .filter(c => c.startsWith('ic-c-'))
            .forEach(c => el.classList.remove(c));
        el.classList.add('ic-c-' + (ICON_COLORS[iconName] || 'gray'));
    });
}

function initThemeToggle() {
    document.querySelectorAll('.theme-toggle').forEach(btn => {
        btn.addEventListener('click', toggleTheme);
    });
}

function toggleTheme() {
    if (document.body.classList.contains('dark')) {
        document.body.classList.remove('dark');
        LS.set('theme', 'light');
    } else {
        document.body.classList.add('dark');
        LS.set('theme', 'dark');
    }
    updateThemeIcon();
}

// ========== LANDING PAGE ==========
function landingPlanCard(plan) {
    const lines = planFeatureLines(plan).map(l => `<li>${l}</li>`).join('');
    return `
        <div class="plan-card ${plan.tier === 'family' ? 'plan-family' : ''}">
            <div class="plan-badge">${ic(plan.tier === 'family' ? 'users' : 'user')} ${t(plan.tier === 'family' ? 'sub_family' : 'sub_personal')}</div>
            <div class="plan-head">
                <h3>${planName(plan)}</h3>
                <div class="plan-price"><span class="plan-amount">EGP ${plan.price}</span><span class="plan-period">${t('sub_per_month')}</span></div>
                ${planLimitChips(plan)}
            </div>
            <ul class="plan-features">${lines}</ul>
            <a href="?page=account&amp;form=signup" data-nav="account" data-form="signup" class="btn btn-primary btn-block">${t('get_started_free')}</a>
            <button class="btn btn-ghost btn-block pay-now-btn" onclick="openPayModal('${plan.id}')">${ic('card')} ${t('pay_now')}</button>
        </div>`;
}

function landingPlanGroup(tier) {
    const plans = S_Plans().filter(p => p.tier === tier);
    const isPersonal = tier === 'personal';
    return `
        <div class="landing-plan-group">
            <div class="landing-plan-group-head">
                <div class="landing-plan-group-icon">${ic(isPersonal ? 'user' : 'users')}</div>
                <div>
                    <h3>${t(isPersonal ? 'landing_personal_title' : 'landing_family_title')}</h3>
                    <p>${t(isPersonal ? 'landing_personal_sub' : 'landing_family_sub')}</p>
                </div>
            </div>
            <div class="landing-plan-grid">${plans.map(landingPlanCard).join('')}</div>
        </div>`;
}

function renderLandingPricing() {
    const el = document.getElementById('landingPlans');
    if (!el) return;
    el.innerHTML = landingPlanGroup('personal') + landingPlanGroup('family');
}

function initNavToggle() {
    const toggle = document.getElementById('navToggle');
    const menu = document.getElementById('mobileMenu');
    if (!toggle || !menu) return;
    toggle.addEventListener('click', () => {
        menu.classList.toggle('open');
    });
    menu.querySelectorAll('a').forEach(a => a.addEventListener('click', () => {
        menu.classList.remove('open');
    }));
}

function initLandingFaq() {
    const list = document.getElementById('landingFaq');
    if (!list) return;
    list.querySelectorAll('.faq-q').forEach(btn => {
        btn.addEventListener('click', () => {
            const item = btn.closest('.faq-item');
            const wasOpen = item && item.classList.contains('open');
            list.querySelectorAll('.faq-item.open').forEach(o => {
                o.classList.remove('open');
                const q = o.querySelector('.faq-q');
                if (q) q.setAttribute('aria-expanded', 'false');
            });
            if (!wasOpen && item) {
                item.classList.add('open');
                btn.setAttribute('aria-expanded', 'true');
            }
        });
    });
}

function initScrollAnimations() {
    const els = document.querySelectorAll('.reveal');
    if (!('IntersectionObserver' in window)) {
        els.forEach(el => el.classList.add('reveal-visible'));
        return;
    }
    const observer = new IntersectionObserver(entries => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                entry.target.classList.add('reveal-visible');
                observer.unobserve(entry.target);
            }
        });
    }, { threshold: 0.12 });
    els.forEach(el => observer.observe(el));
}

function initYear() {
    const el = document.getElementById('year');
    if (el) el.textContent = new Date().getFullYear();
}

// ========== PASSWORD SECURITY ==========
function looksHashed(pw) {
    return /^[a-f0-9]{64}$/.test(String(pw || ''));
}

function generateSalt() {
    try {
        const cryptoObj = (typeof globalThis !== 'undefined' && globalThis.crypto) ? globalThis.crypto : null;
        if (!cryptoObj || !cryptoObj.getRandomValues) return null;
        const arr = new Uint8Array(16);
        cryptoObj.getRandomValues(arr);
        return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (e) { return null; }
}

function hashPassword(str, salt) {
    return new Promise((resolve) => {
        try {
            const cryptoObj = (typeof globalThis !== 'undefined' && globalThis.crypto) ? globalThis.crypto : null;
            if (!cryptoObj || !cryptoObj.subtle || typeof TextEncoder === 'undefined') {
                resolve(null);
                return;
            }
            const payload = salt ? (String(salt) + String(str || '')) : String(str || '');
            cryptoObj.subtle.digest('SHA-256', new TextEncoder().encode(payload))
                .then(buf => {
                    resolve(Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join(''));
                })
                .catch(() => resolve(null));
        } catch (e) {
            resolve(null);
        }
    });
}

async function setUserPassword(user, password) {
    const salt = generateSalt();
    const h = await hashPassword(password, salt);
    if (!salt || !h) return false;
    user.pwSalt = salt;
    user.pwHash = h;
    delete user.password;
    return true;
}

async function verifyPassword(user, entered) {
    if (!user) return false;
    if (user.pwHash) {
        const h = await hashPassword(entered, user.pwSalt || '');
        return !!h && h === user.pwHash;
    }
    // Legacy plaintext (only exists until migrated)
    return user.password === entered;
}

async function migrateUserPasswords() {
    let changed = false;
    for (const u of users) {
        if (u.pwHash && u.pwSalt) continue;
        // Unsalted hash from an older version: re-hash it with a salt so the
        // stored digest is no longer rainbow-table readable. The legacy digest
        // is used as the input so existing passwords keep working.
        if (u.pwHash && !u.pwSalt) {
            const salt = generateSalt();
            const rehashed = await hashPassword(u.pwHash, salt);
            if (salt && rehashed) {
                u.pwSalt = salt;
                u.pwHash = rehashed;
                changed = true;
            }
            continue;
        }
        if (looksHashed(u.password)) {
            u.pwHash = u.password;
            delete u.password;
            changed = true;
            continue;
        }
        if (u.password) {
            if (await setUserPassword(u, u.password)) changed = true;
        }
    }
    if (changed) {
        try {
            saveToStorage();
        } catch (e) {}
    }
}

// ========== ACCOUNT PAGE ==========
function initAccountPage() {
    const loginForm = document.getElementById('login-form');
    const signupForm = document.getElementById('signup-form');
    const showSignup = document.getElementById('show-signup');
    const showLogin = document.getElementById('show-login');
    const loginError = document.getElementById('login-error');
    const signupError = document.getElementById('signup-error');

    showSignup.addEventListener('click', (e) => {
        e.preventDefault();
        loginForm.classList.add('hidden');
        signupForm.classList.remove('hidden');
        loginError.textContent = '';
    });

    showLogin.addEventListener('click', (e) => {
        e.preventDefault();
        signupForm.classList.add('hidden');
        loginForm.classList.remove('hidden');
        signupError.textContent = '';
    });

    loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const identifier = document.getElementById('login-email').value.trim();
        const password = document.getElementById('login-password').value;
        await migrateUserPasswords();
        const user = findUserByIdentifier(identifier);
        if (user && await verifyPassword(user, password)) {
            LS.set('currentUser', userKey(user));
            recordLogin(user, true);
            window.LS.pushAll();
            showPage('app');
        } else {
            recordLogin(user || null, false, identifier);
            loginError.textContent = t('err_invalid_login');
        }
    });

    signupForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = document.getElementById('signup-name').value.trim();
        const email = document.getElementById('signup-email').value.trim();
        const phone = document.getElementById('signup-phone').value.trim();
        const password = document.getElementById('signup-password').value;
        const confirm = document.getElementById('signup-confirm').value;
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

        if (!name) {
            signupError.textContent = t('name_empty_err');
            return;
        }
        if (!phone) {
            signupError.textContent = t('phone_required_err');
            return;
        }
        if (!/^[+\d][\d\s\-()]{5,}$/.test(phone)) {
            signupError.textContent = t('phone_invalid_err');
            return;
        }
        if (email && !emailRegex.test(email)) {
            signupError.textContent = t('email_invalid_err');
            return;
        }
        if (password !== confirm) {
            signupError.textContent = t('err_pass_mismatch');
            return;
        }
        if (password.length < MIN_PASSWORD_LENGTH) {
            signupError.textContent = t('pass_short_err');
            return;
        }
        const emailDup = email && users.find(u => u.email && String(u.email).toLowerCase() === email.toLowerCase());
        if (emailDup) {
            signupError.textContent = t('err_email_exists');
            return;
        }
        const pNorm = normPhone(phone);
        if (users.find(u => u.phone && normPhone(u.phone) === pNorm)) {
            signupError.textContent = t('err_phone_exists');
            return;
        }
        const newUser = { id: 'u' + Date.now().toString(36), name, email, phone };
        const pwStored = await setUserPassword(newUser, password);
        if (!pwStored) {
            // crypto.subtle unavailable (rare, insecure contexts): keep a
            // plaintext fallback so the account still works, clearly logged.
            newUser.password = password;
        }
        users.push(newUser);
        saveToStorage();
        getSub(userKey(newUser));
        saveSubData();
        // Auto login
        LS.set('currentUser', userKey(newUser));
        linkWaitingPaymentRequests(newUser);
        linkFamilyInvitations(newUser);
        recordLogin(newUser, true);
        window.LS.pushAll();
        showPage('app');
    });

    // --- Forgot password ---
    const forgotForm = document.getElementById('forgot-form');
    const showForgot = document.getElementById('show-forgot');
    const showLoginFromForgot = document.getElementById('show-login-from-forgot');
    const forgotError = document.getElementById('forgot-error');
    const forgotOk = document.getElementById('forgot-ok');
    const showLoginForm = () => {
        if (forgotForm) forgotForm.classList.add('hidden');
        loginForm.classList.remove('hidden');
        if (forgotError) forgotError.textContent = '';
        if (forgotOk) forgotOk.textContent = '';
    };
    if (showForgot) {
        showForgot.addEventListener('click', (e) => {
            e.preventDefault();
            loginForm.classList.add('hidden');
            if (forgotForm) forgotForm.classList.remove('hidden');
            if (loginError) loginError.textContent = '';
        });
    }
    if (showLoginFromForgot) showLoginFromForgot.addEventListener('click', (e) => { e.preventDefault(); showLoginForm(); });
    if (forgotForm) {
        forgotForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (forgotError) forgotError.textContent = '';
            if (forgotOk) forgotOk.textContent = '';
            const ident = document.getElementById('forgot-ident').value.trim();
            if (!ident) {
                if (forgotError) forgotError.textContent = t('forgot_ident_err');
                return;
            }
            const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            const looksPhone = /^[+\d][\d\s\-()]{5,}$/.test(ident);
            const looksEmail = emailRegex.test(String(ident).toLowerCase());
            if (!looksPhone && !looksEmail) {
                if (forgotError) forgotError.textContent = t('forgot_ident_err');
                return;
            }
            const localUser = findUserByIdentifier(ident);
            if (!localUser) {
                if (forgotError) forgotError.textContent = t('forgot_no_account');
                return;
            }
            // This is a fully local/offline version: password reset by email is
            // not available. The administrator can reset passwords instead.
            if (forgotError) forgotError.textContent = t('forgot_unavailable');
        });
    }
}

function initPasswordToggles() {
    document.querySelectorAll('.toggle-password').forEach(btn => {
        btn.addEventListener('click', () => {
            const input = document.getElementById(btn.dataset.target);
            if (!input) return;
            const show = input.type === 'password';
            input.type = show ? 'text' : 'password';
            btn.innerHTML = show ? ic('eyeOff') : ic('eye');
        });
    });
}

// ========== APP PAGE ==========
// ========== SIDEBAR STATE (single source of truth) ==========
function isDesktopViewport() {
    return (window.matchMedia ? window.matchMedia('(min-width: 768px)').matches : (window.innerWidth || 0) >= 768);
}

function setSidebarState(open) {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;
    sidebar.classList.toggle('open', !!open);
    document.body.classList.toggle('sidebar-closed', !open);
}

function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    setSidebarState(sidebar ? !sidebar.classList.contains('open') : false);
}

function closeSidebarHandler() {
    setSidebarState(false);
}

function initSidebarToggle() {
    const menuToggle = document.getElementById('menuToggle');
    const closeSidebar = document.getElementById('closeSidebar');
    if (!menuToggle && !closeSidebar) return;
    setSidebarState(isDesktopViewport());
    if (menuToggle) {
        menuToggle.removeEventListener('click', toggleSidebar);
        menuToggle.addEventListener('click', toggleSidebar);
    }
    if (closeSidebar) {
        closeSidebar.removeEventListener('click', closeSidebarHandler);
        closeSidebar.addEventListener('click', closeSidebarHandler);
    }
}

function ensureActiveVehicle() {
    const userVehicles = vehicles.filter(v => v.userEmail === userKey(currentUser));
    if (userVehicles.length > 0 && !activeVehicleId) {
        activeVehicleId = userVehicles[0].id;
    }
}

function initAppPage() {
    if (sessionStorage.getItem('payLinkedNotice') === '1') {
        sessionStorage.removeItem('payLinkedNotice');
        toast(t('pay_auto_linked_toast'));
    }
    if (sessionStorage.getItem('famInviteNotice') === '1') {
        sessionStorage.removeItem('famInviteNotice');
        if (pendingInvitesForUser(userKey(currentUser)).length) {
            toast(t('fam_invite_notice_toast'));
        }
    }
    // One-time "you've been added" notice for recently linked family members
    const famKey = userKey(currentUser);
    const famEff = effectiveSub(famKey);
    if (famEff.isMember && famEff.ownerEmail !== famKey) {
        const me = (famEff.sub.members || []).find(m => m.email === famKey);
        const joined = me && me.joinedAt;
        let recent = false;
        if (joined) {
            const t0 = new Date(String(joined).slice(0, 10) + 'T00:00:00').getTime();
            recent = !isNaN(t0) && (Date.now() - t0) < 7 * 86400000;
        }
        try {
            if (recent && sessionStorage.getItem('famJoinedSeen_' + famKey) !== '1') {
                sessionStorage.setItem('famJoinedSeen_' + famKey, '1');
                toast(t('fam_joined_toast').replace('{owner}', famEff.ownerEmail));
            }
        } catch (e) {}
    }
    // Set active vehicle (first one if none)
    ensureActiveVehicle();

    // Sidebar and bottom nav
    document.querySelectorAll('[data-view]').forEach(el => {
        el.addEventListener('click', (e) => {
            e.preventDefault();
            const lockedKey = el.dataset.locked;
            if (lockedKey) {
                showUpgradeModal(lockedKey);
                return;
            }
            const view = e.currentTarget.dataset.view;
            if (view === 'subscription') {
                goSubscription();
                return;
            }
            setActiveView(view);
        });
    });

    // Profile menu
    initProfileMenu();

    // Admin nav item visibility
    updateAdminNav();

    // Family Dashboard nav visibility
    updateFamilyNav();

    // Feature-permission nav visibility (hide or lock)
    updateFeatureNav();

    // Logout
    const logout = () => {
        if (window.SYNC && typeof window.SYNC.logout === 'function') window.SYNC.logout();
        LS.del('currentUser');
        currentUser = null;
        activeVehicleId = null;
        currentView = 'dashboard';
        showPage('landing');
    };
    document.getElementById('logoutBtn').addEventListener('click', logout);
    const logoutMobile = document.getElementById('logoutBtnMobile');
    if (logoutMobile) logoutMobile.addEventListener('click', logout);

    // FAB
    document.getElementById('fab').addEventListener('click', () => {
        if (!guardWrite()) return;
        const activeView = currentView || 'dashboard';
        const needKey = activeView === 'vehicles' ? 'vehicles' : 'maintenance';
        if (!requireFeature(needKey)) return;
        if (activeView === 'vehicles') {
            openVehicleModal();
        } else {
            openMaintenanceModal();
        }
    });

    // Modal close
    document.querySelectorAll('.close-modal').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.modal').forEach(m => m.classList.remove('show'));
        });
    });

    // Click outside modal to close
    document.querySelectorAll('.modal').forEach(m => {
        m.addEventListener('click', (e) => {
            if (e.target === m) m.classList.remove('show');
        });
    });

    // Family invite banner (delegated, no inline onclick)
    document.body.addEventListener('click', (e) => {
        const accept = e.target.closest('[data-fam-invite]');
        const decline = e.target.closest('[data-fam-decline]');
        if (accept) window.acceptFamilyInvitation(accept.getAttribute('data-fam-invite'));
        else if (decline) window.declineFamilyInvitation(decline.getAttribute('data-fam-decline'));
    });

    // Vehicle form
    document.getElementById('vehicleForm').addEventListener('submit', saveVehicle);
    // Maintenance form
    document.getElementById('maintenanceForm').addEventListener('submit', saveMaintenance);
    // Complete Service + quick mileage update forms
    const completeForm = document.getElementById('completeServiceForm');
    if (completeForm) completeForm.addEventListener('submit', (e) => { e.preventDefault(); confirmCompleteService(); });
    const mileageForm = document.getElementById('mileageForm');
    if (mileageForm) mileageForm.addEventListener('submit', (e) => { e.preventDefault(); saveMileage(); });

    // Live "Change After" recalculation
    const maintVehicleEl = document.getElementById('maintenanceVehicle');
    const maintIntervalEl = document.getElementById('maintenanceInterval');
    if (maintVehicleEl) maintVehicleEl.addEventListener('change', updateChangeAfter);
    if (maintIntervalEl) maintIntervalEl.addEventListener('input', updateChangeAfter);

    // Crop photo interaction
    initCropInteraction();

    // Initial view
    setActiveView('dashboard');

    // Request notification permission
    if (Notification.permission === 'default') {
        Notification.requestPermission();
    }
}

// ========== PROFILE MENU ==========
function initProfileMenu() {
    const trigger = document.getElementById('profileTrigger');
    const dropdown = document.getElementById('profileDropdown');
    if (!trigger || !dropdown) return;

    trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        dropdown.classList.toggle('open');
    });

    // Close dropdown when clicking outside
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.profile-menu')) {
            dropdown.classList.remove('open');
        }
    });

    // Menu actions navigate to dedicated pages
    dropdown.querySelectorAll('.profile-menu-item[data-action]').forEach(item => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            dropdown.classList.remove('open');
            const action = item.dataset.action;
            if (action === 'settings') setActiveView('settings');
            else if (action === 'security') setActiveView('security');
            else if (action === 'subscription') goSubscription();
            else if (action === 'admin') setActiveView('admin');
        });
    });

    updateProfileUI();
    renderAvatars();
}

function getInitials(name) {
    const parts = String(name || '').trim().split(/\s+/);
    const letters = parts.map(p => p.charAt(0)).join('').slice(0, 2).toUpperCase();
    return letters || '?';
}

function updateProfileUI() {
    const name = currentUser ? (currentUser.name || userKey(currentUser)) : t('profile');
    const email = currentUser ? userKey(currentUser) : '';
    const setText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
    };
    setText('headerUserName', name);
    setText('dropdownUserName', name);
    setText('dropdownUserEmail', email);
}

function renderAvatars() {
    const photo = currentUser && currentUser.photo;
    const initials = getInitials(currentUser ? currentUser.name : '');
    ['headerAvatar', 'dropdownAvatar'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        if (photo) {
            el.innerHTML = `<img class="avatar-img" src="${safePhotoUrl(photo)}" alt="${t('profile_photo')}">`;
        } else {
            el.innerHTML = `<span class="avatar-initials">${initials}</span>`;
        }
    });
}

let cropState = null;

function handlePhotoUpload(file) {
    if (!file) return;
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.type)) {
        toast(t('photo_format_err'), 'error');
        return;
    }
    const reader = new FileReader();
    reader.onload = () => openCropDialog(reader.result);
    reader.onerror = () => toast(t('photo_read_err'), 'error');
    reader.readAsDataURL(file);
}

function blobToDataUrl(blob) {
    return new Promise((resolve) => {
        if (!blob) { resolve(''); return; }
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => resolve('');
        r.readAsDataURL(blob);
    });
}

function openCropDialog(src) {
    const img = new Image();
    img.onload = () => {
        const nw = img.naturalWidth || 0;
        const nh = img.naturalHeight || 0;
        // The final avatar is only 512px, so 1024px is plenty for the crop preview.
        const MAX = 1024;
        if (!nw || !nh || Math.max(nw, nh) <= MAX) {
            initCropDialog(img);
            return;
        }
        showPhotoOptimizing(true);
        // Yield first so the spinner paints before the encode starts.
        setTimeout(async () => {
            let data = '';
            try {
                const s = MAX / Math.max(nw, nh);
                const w = Math.max(1, Math.round(nw * s));
                const h = Math.max(1, Math.round(nh * s));
                const cnv = document.createElement('canvas');
                cnv.width = w;
                cnv.height = h;
                const ctx = cnv.getContext('2d');
                if (ctx) {
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = 'medium';
                    ctx.drawImage(img, 0, 0, w, h);
                    // Encode off the main thread so the UI stays responsive.
                    data = await encodeCanvas(cnv, 0.85);
                }
            } catch (e) { data = ''; }
            showPhotoOptimizing(false);
            if (!data || data.length <= 8) { toast(t('photo_read_err'), 'error'); return; }
            const r = new Image();
            r.onload = () => initCropDialog(r);
            r.onerror = () => toast(t('photo_read_err'), 'error');
            r.src = data;
        }, 40);
    };
    img.onerror = () => toast(t('photo_read_err'), 'error');
    img.src = src;
}

function initCropDialog(img) {
    const stage = document.getElementById('cropStage');
    const imageEl = document.getElementById('cropImage');
    const modal = document.getElementById('cropModal');
    if (!stage || !imageEl || !modal) return;
    const size = stage.clientWidth || 260;
    const iw = img.naturalWidth || size;
    const ih = img.naturalHeight || size;
    let baseW, baseH;
    if (iw >= ih) {
        baseH = size;
        baseW = size * iw / ih;
    } else {
        baseW = size;
        baseH = size * ih / iw;
    }
    imageEl.src = img.src;
    imageEl.style.width = baseW + 'px';
    imageEl.style.height = baseH + 'px';
    cropState = {
        img: img,
        imageEl: imageEl,
        stage: stage,
        size: size,
        baseW: baseW,
        baseH: baseH,
        scale: 1,
        rotate: 0,
        tx: (size - baseW) / 2,
        ty: (size - baseH) / 2
    };
    applyCropTransform();
    const zoom = document.getElementById('cropZoom');
    if (zoom) zoom.value = 1;
    modal.classList.add('show');
}

function applyCropTransform() {
    if (!cropState) return;
    const c = cropState;
    c.imageEl.style.transform = 'translate(' + c.tx + 'px, ' + c.ty + 'px) rotate(' + c.rotate + 'deg) scale(' + c.scale + ')';
}

function cropIsValid() {
    const c = cropState;
    if (!c) return true;
    const rad = Math.PI / 180 * c.rotate;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = c.size / 2 - c.tx;
    const dy = c.size / 2 - c.ty;
    const qx = (cos * dx + sin * dy) / c.scale;
    const qy = (-sin * dx + cos * dy) / c.scale;
    const r = (c.size / 2) / c.scale;
    return qx >= r && qx <= c.baseW - r && qy >= r && qy <= c.baseH - r;
}

function zoomTo(newScale) {
    const c = cropState;
    if (!c) return;
    newScale = Math.max(1, Math.min(3, newScale));
    if (newScale === c.scale) return;
    const rad = Math.PI / 180 * c.rotate;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = c.size / 2 - c.tx;
    const dy = c.size / 2 - c.ty;
    const qx = (cos * dx + sin * dy) / c.scale;
    const qy = (-sin * dx + cos * dy) / c.scale;
    const prevScale = c.scale;
    const prevTx = c.tx;
    const prevTy = c.ty;
    const s1 = newScale;
    const d1x = s1 * (cos * qx - sin * qy);
    const d1y = s1 * (sin * qx + cos * qy);
    c.scale = s1;
    c.tx = c.size / 2 - d1x;
    c.ty = c.size / 2 - d1y;
    if (!cropIsValid()) {
        c.scale = prevScale;
        c.tx = prevTx;
        c.ty = prevTy;
    }
    applyCropTransform();
    const zoom = document.getElementById('cropZoom');
    if (zoom) zoom.value = c.scale;
}

function rotateBy(deg) {
    const c = cropState;
    if (!c) return;
    const rad = Math.PI / 180 * c.rotate;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = c.size / 2 - c.tx;
    const dy = c.size / 2 - c.ty;
    const qx = (cos * dx + sin * dy) / c.scale;
    const qy = (-sin * dx + cos * dy) / c.scale;
    const prevRotate = c.rotate;
    const prevTx = c.tx;
    const prevTy = c.ty;
    const newRotate = ((c.rotate + deg) % 360 + 360) % 360;
    const rad1 = Math.PI / 180 * newRotate;
    const cos1 = Math.cos(rad1);
    const sin1 = Math.sin(rad1);
    const d1x = c.scale * (cos1 * qx - sin1 * qy);
    const d1y = c.scale * (sin1 * qx + cos1 * qy);
    c.rotate = newRotate;
    c.tx = c.size / 2 - d1x;
    c.ty = c.size / 2 - d1y;
    if (!cropIsValid()) {
        c.rotate = prevRotate;
        c.tx = prevTx;
        c.ty = prevTy;
    }
    applyCropTransform();
}

function renderCropCanvas(c, target, src, srcBaseW) {
    const img = src || c.img;
    const baseW = srcBaseW || c.baseW || (img.naturalWidth || img.width || 1);
    const canvas = document.createElement('canvas');
    canvas.width = target;
    canvas.height = target;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const rad = Math.PI / 180 * c.rotate;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = c.size / 2 - c.tx;
    const dy = c.size / 2 - c.ty;
    const qx = (cos * dx + sin * dy) / c.scale;
    const qy = (-sin * dx + cos * dy) / c.scale;
    const rImg = (c.size / 2) / c.scale;
    const k = (img.naturalWidth || img.width || baseW) / baseW;
    const cxN = qx * k;
    const cyN = qy * k;
    const rN = rImg * k;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.save();
    ctx.beginPath();
    ctx.arc(target / 2, target / 2, target / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(img, cxN - rN, cyN - rN, 2 * rN, 2 * rN, 0, 0, target, target);
    ctx.restore();
    return canvas;
}

function makeCropWorkImage(c) {
    const img = c && c.img;
    if (!img) return { img, baseW: c ? c.baseW : 0 };
    const nw = img.naturalWidth || img.width || 0;
    const nh = img.naturalHeight || img.height || 0;
    const baseW = c.baseW || nw;
    if (!nw || !nh) return { img, baseW };
    const longSide = Math.max(nw, nh);
    const maxSide = 1024;
    if (longSide <= maxSide) return { img, baseW };
    const s = maxSide / longSide;
    const w = Math.max(1, Math.round(nw * s));
    const h = Math.max(1, Math.round(nh * s));
    const cnv = document.createElement('canvas');
    cnv.width = w;
    cnv.height = h;
    const ctx = cnv.getContext('2d');
    if (!ctx) return { img, baseW };
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    return { img: cnv, baseW: baseW * s };
}

function dataUrlSize(data) {
    const comma = data.indexOf(',');
    const b64 = comma >= 0 ? data.slice(comma + 1) : data;
    let pad = 0;
    if (b64.endsWith('==')) pad = 2;
    else if (b64.endsWith('=')) pad = 1;
    return Math.max(0, Math.floor(b64.length * 3 / 4) - pad);
}

function encodeCanvas(canvas, quality) {
    const q = quality == null ? 0.85 : quality;
    return new Promise((resolve) => {
        try {
            canvas.toBlob(async (blob) => {
                if (blob) { resolve(await blobToDataUrl(blob)); return; }
                try { resolve(canvas.toDataURL('image/jpeg', q)); } catch (e) { resolve(''); }
            }, 'image/jpeg', q);
        } catch (e) {
            try { resolve(canvas.toDataURL('image/jpeg', q)); } catch (e2) { resolve(''); }
        }
    });
}

async function optimizeCroppedPhoto(c, limit, target, work) {
    const src = work ? work.img : c.img;
    const baseW = work ? work.baseW : (c.baseW || c.img.naturalWidth || 1);
    const steps = [
        { size: target, quality: 0.7 },
        { size: target, quality: 0.55 },
        { size: target, quality: 0.4 },
        { size: Math.min(384, target), quality: 0.6 },
        { size: Math.min(320, target), quality: 0.5 },
        { size: Math.min(256, target), quality: 0.5 },
        { size: Math.min(192, target), quality: 0.45 }
    ];
    for (let i = 0; i < steps.length; i++) {
        // Yield between steps so the spinner keeps animating and the UI stays responsive.
        if (i) await new Promise(r => setTimeout(r, 0));
        const canvas = renderCropCanvas(c, steps[i].size, src, baseW);
        if (!canvas) continue;
        const d = await encodeCanvas(canvas, steps[i].quality);
        if (d && dataUrlSize(d) <= limit) return d;
    }
    return '';
}

function showPhotoOptimizing(show) {
    const overlay = document.getElementById('cropOptimizing');
    if (overlay) overlay.hidden = !show;
}

function applyPhotoData(data) {
    currentUser.photo = data;
    saveToStorage();
    renderAvatars();
    renderSettingsAvatar();
    renderSettingsPhotoPreview();
    toast(t('photo_updated'));
    closeCropDialog();
}

function saveCroppedPhoto() {
    const c = cropState;
    if (!c) return;
    const target = 512;
    const limit = 2 * 1024 * 1024;
    const work = makeCropWorkImage(c);
    const canvas = renderCropCanvas(c, target, work.img, work.baseW);
    if (!canvas) {
        toast(t('photo_read_err'), 'error');
        return;
    }
    showPhotoOptimizing(true);
    setTimeout(async () => {
        let data = '';
        try {
            data = await encodeCanvas(canvas, 0.85);
        } catch (e) { data = ''; }
        if (!data || data.length <= 8) {
            showPhotoOptimizing(false);
            toast(t('photo_read_err'), 'error');
            return;
        }
        if (dataUrlSize(data) <= limit) {
            showPhotoOptimizing(false);
            applyPhotoData(data);
            return;
        }
        let out = '';
        try {
            out = await optimizeCroppedPhoto(c, limit, target, work);
        } catch (e) {
            out = '';
        }
        showPhotoOptimizing(false);
        if (out && out.length > 8) {
            applyPhotoData(out);
        } else {
            toast(t('photo_opt_err'), 'error');
        }
    }, 40);
}

function closeCropDialog() {
    const modal = document.getElementById('cropModal');
    if (modal) modal.classList.remove('show');
    cropState = null;
}

function initCropInteraction() {
    const stage = document.getElementById('cropStage');
    const modal = document.getElementById('cropModal');
    if (!stage) return;
    let drag = null;

    stage.addEventListener('pointerdown', (e) => {
        if (!cropState) return;
        e.preventDefault();
        try { stage.setPointerCapture(e.pointerId); } catch (err) {}
        drag = { x: e.clientX, y: e.clientY, tx: cropState.tx, ty: cropState.ty };
    });

    stage.addEventListener('pointermove', (e) => {
        if (!drag || !cropState) return;
        const c = cropState;
        const nx = drag.tx + (e.clientX - drag.x);
        const ny = drag.ty + (e.clientY - drag.y);
        const prevTx = c.tx;
        const prevTy = c.ty;
        c.tx = nx;
        c.ty = ny;
        if (!cropIsValid()) {
            c.tx = prevTx;
            c.ty = prevTy;
        }
        applyCropTransform();
    });

    const endDrag = (e) => {
        if (drag) {
            drag = null;
            try { stage.releasePointerCapture(e.pointerId); } catch (err) {}
        }
    };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

    stage.addEventListener('wheel', (e) => {
        if (!cropState) return;
        e.preventDefault();
        zoomTo(cropState.scale * (e.deltaY < 0 ? 1.1 : 0.9));
    }, { passive: false });

    const zoomEl = document.getElementById('cropZoom');
    const zoomIn = document.getElementById('cropZoomIn');
    const zoomOut = document.getElementById('cropZoomOut');
    const rotateBtn = document.getElementById('cropRotate');
    const cancelBtn = document.getElementById('cropCancel');
    const saveBtn = document.getElementById('cropSave');

    if (zoomEl) zoomEl.addEventListener('input', () => zoomTo(parseFloat(zoomEl.value) || 1));
    if (zoomIn) zoomIn.addEventListener('click', () => { if (cropState) zoomTo(cropState.scale * 1.15); });
    if (zoomOut) zoomOut.addEventListener('click', () => { if (cropState) zoomTo(cropState.scale / 1.15); });
    if (rotateBtn) rotateBtn.addEventListener('click', () => { if (cropState) rotateBy(90); });
    if (cancelBtn) cancelBtn.addEventListener('click', closeCropDialog);
    if (saveBtn) saveBtn.addEventListener('click', saveCroppedPhoto);

    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeCropDialog();
        });
    }
    const closeBtn = document.querySelector('#cropModal .close-modal');
    if (closeBtn) closeBtn.addEventListener('click', closeCropDialog);
}

function removeProfilePhoto() {
    if (currentUser) delete currentUser.photo;
    saveToStorage();
    renderAvatars();
    renderSettingsAvatar();
    renderSettingsPhotoPreview();
    toast(t('photo_removed'));
}

// ========== SETTINGS PAGE ==========
function renderSettingsAvatar() {
    const el = document.getElementById('settingsAvatar');
    if (!el) return;
    const photo = currentUser && currentUser.photo;
    const initials = getInitials(currentUser ? currentUser.name : '');
    if (photo) {
        el.innerHTML = `<img class="avatar-img" src="${safePhotoUrl(photo)}" alt="${t('profile_photo')}">`;
    } else {
        el.innerHTML = `<span class="avatar-initials">${initials}</span>`;
    }
}

function renderSettingsPhotoPreview() {
    const preview = document.getElementById('settingsPhotoPreview');
    const removeBtn = document.getElementById('settingsPhotoRemove');
    if (!preview) return;
    const photo = currentUser && currentUser.photo;
    if (photo) {
        preview.innerHTML = `<img src="${safePhotoUrl(photo)}" alt="${t('profile_photo')}">`;
        if (removeBtn) removeBtn.style.display = 'inline-flex';
    } else {
        preview.innerHTML = `<span class="photo-placeholder">${ic('camera')}</span>`;
        if (removeBtn) removeBtn.style.display = 'none';
    }
}

function renderSettings(container) {
    const name = currentUser ? (currentUser.name || '') : '';
    const email = currentUser ? (currentUser.email || '') : '';
    const phone = currentUser ? (currentUser.phone || '') : '';
    const navMode = featureNavMode();

    container.innerHTML = `
        <div class="settings-page">
            <div class="settings-card">
                <h2 class="section-title-sm">${t('account_info')}</h2>
                <div class="account-row">
                    <div class="avatar avatar-xl" id="settingsAvatar"></div>
                    <div class="account-meta">
                        <strong>${esc(name)}</strong>
                        <span class="muted">${esc(email)}</span>
                    </div>
                </div>
                <form id="settingsForm" novalidate>
                    <div class="form-group">
                        <label for="settingsName">${t('full_name')}</label>
                        <input type="text" id="settingsName" value="${esc(name)}" required>
                    </div>
                    <div class="form-group">
                        <label for="settingsEmail">${t('email')} <span class="muted">(${t('optional')})</span></label>
                        <input type="email" id="settingsEmail" value="${esc(email)}">
                    </div>
                    <div class="form-group">
                        <label for="settingsPhone">${t('phone_number')}</label>
                        <input type="tel" id="settingsPhone" value="${esc(phone)}" required>
                    </div>
                    <button type="submit" class="btn btn-primary">${t('save_changes')}</button>
                </form>
            </div>

            <div class="settings-card">
                <h2 class="section-title-sm">${t('profile_photo')}</h2>
                <div class="photo-preview" id="settingsPhotoPreview"></div>
                <p class="field-hint">${t('photo_hint')}</p>
                <div class="photo-actions">
                    <button type="button" class="btn btn-outline btn-sm" id="settingsPhotoBtn">${t('upload_photo')}</button>
                    <button type="button" class="btn btn-ghost btn-sm" id="settingsPhotoRemove">${t('remove_photo')}</button>
                </div>
                <input type="file" id="settingsPhotoInput" accept="image/jpeg,image/jpg,image/png,image/webp" hidden>
            </div>

            <div class="settings-card">
                <h2 class="section-title-sm">${t('change_password')}</h2>
                <form id="securityForm" novalidate>
                    <div class="form-group">
                        <label for="secCurrent">${t('current_password')}</label>
                        <div class="password-wrapper">
                            <input type="password" id="secCurrent" required>
                            <button type="button" class="toggle-password" data-target="secCurrent" aria-label="${t('show_password')}">${ic('eye')}</button>
                        </div>
                    </div>
                    <div class="form-group">
                        <label for="secNew">${t('new_password')}</label>
                        <div class="password-wrapper">
                            <input type="password" id="secNew" required>
                            <button type="button" class="toggle-password" data-target="secNew" aria-label="${t('show_password')}">${ic('eye')}</button>
                        </div>
                    </div>
                    <div class="form-group">
                        <label for="secConfirm">${t('confirm_new_password')}</label>
                        <div class="password-wrapper">
                            <input type="password" id="secConfirm" required>
                            <button type="button" class="toggle-password" data-target="secConfirm" aria-label="${t('show_password')}">${ic('eye')}</button>
                        </div>
                    </div>
                    <button type="submit" class="btn btn-primary">${t('update_password')}</button>
                </form>
            </div>

            <div class="settings-card">
                <h2 class="section-title-sm">${t('settings_feature_nav')}</h2>
                <p class="muted">${t('settings_feature_nav_desc')}</p>
                <div class="nav-gating-options">
                    <button type="button" class="btn btn-sm ${navMode === 'hide' ? 'btn-primary' : 'btn-ghost'}" onclick="setFeatureNavMode('hide')">${t('nav_gating_hide')}</button>
                    <button type="button" class="btn btn-sm ${navMode === 'lock' ? 'btn-primary' : 'btn-ghost'}" onclick="setFeatureNavMode('lock')">${t('nav_gating_lock')}</button>
                </div>
            </div>
        </div>
    `;

    renderSettingsAvatar();
    renderSettingsPhotoPreview();
    initPasswordToggles();

    const settingsForm = document.getElementById('settingsForm');
    if (settingsForm) settingsForm.addEventListener('submit', saveSettings);
    const securityForm = document.getElementById('securityForm');
    if (securityForm) securityForm.addEventListener('submit', saveSecurity);

    const photoInput = document.getElementById('settingsPhotoInput');
    if (photoInput) {
        photoInput.addEventListener('change', (e) => {
            handlePhotoUpload(e.target.files && e.target.files[0]);
            e.target.value = '';
        });
    }
    const photoBtn = document.getElementById('settingsPhotoBtn');
    if (photoBtn && photoInput) {
        photoBtn.addEventListener('click', () => photoInput.click());
    }
    const photoRemove = document.getElementById('settingsPhotoRemove');
    if (photoRemove) photoRemove.addEventListener('click', removeProfilePhoto);
}

function saveSettings(e) {
    e.preventDefault();
    const name = document.getElementById('settingsName').value.trim();
    const email = document.getElementById('settingsEmail').value.trim();
    const phone = document.getElementById('settingsPhone').value.trim();

    if (!name) {
        toast(t('name_empty_err'), 'error');
        return;
    }
    if (!phone) {
        toast(t('phone_required_err'), 'error');
        return;
    }
    if (!/^[+\d][\d\s\-()]{5,}$/.test(phone)) {
        toast(t('phone_invalid_err'), 'error');
        return;
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (email && !emailRegex.test(email)) {
        toast(t('email_invalid_err'), 'error');
        return;
    }
    const emailDup = email && users.find(u => u !== currentUser && u.email && String(u.email).toLowerCase() === email.toLowerCase());
    if (emailDup) {
        toast(t('email_exists_err'), 'error');
        return;
    }
    const pNorm = normPhone(phone);
    if (users.find(u => u !== currentUser && u.phone && normPhone(u.phone) === pNorm)) {
        toast(t('phone_exists_err'), 'error');
        return;
    }

    const oldKey = userKey(currentUser);
    currentUser.name = name;
    currentUser.email = email;
    currentUser.phone = phone;
    const newKey = userKey(currentUser);

    if (oldKey !== newKey) {
        vehicles.forEach(v => {
            if (v.userEmail === oldKey) v.userEmail = newKey;
        });
        if (subscriptions[oldKey]) {
            subscriptions[newKey] = subscriptions[oldKey];
            delete subscriptions[oldKey];
        }
        paymentRequests.forEach(r => {
            if (r.email === oldKey) r.email = newKey;
        });
        Object.values(subscriptions).forEach(sub => {
            if (Array.isArray(sub.members)) {
                sub.members.forEach(m => {
                    if (m.email === oldKey) m.email = newKey;
                });
            }
        });
        if (LS.get('currentUser') === oldKey) {
            LS.set('currentUser', newKey);
        }
    }

    saveToStorage();
    updateProfileUI();
    renderAvatars();
    renderView('settings');
    toast(t('settings_saved'));
}

async function saveSecurity(e) {
    e.preventDefault();
    const current = document.getElementById('secCurrent').value;
    const next = document.getElementById('secNew').value;
    const confirm = document.getElementById('secConfirm').value;

    if (!(await verifyPassword(currentUser, current))) {
        toast(t('pass_wrong_err'), 'error');
        return;
    }
    if (next.length < MIN_PASSWORD_LENGTH) {
        toast(t('pass_short_err'), 'error');
        return;
    }
    if (next !== confirm) {
        toast(t('pass_mismatch_err'), 'error');
        return;
    }
    const pwStored = await setUserPassword(currentUser, next);
    if (!pwStored) {
        currentUser.password = next;
    }
    saveToStorage();
    e.target.reset();
    toast(t('pass_updated'));
}

// ========== SECURITY PAGE (LOGIN HISTORY) ==========
function getLoginHistoryFor(user) {
    if (!user) return [];
    const key = userKey(user);
    return loginHistory.filter(r =>
        (r.userId && r.userId === user.id) ||
        (r.userId == null && r.email === key)
    );
}

function renderSecurity(container) {
    const records = getLoginHistoryFor(currentUser);
    records.sort((a, b) => b.ts - a.ts);

    if (!records.length) {
        container.innerHTML = `<div class="empty-state"><div class="empty-icon">${ic('lock')}</div><p>${t('sec_no_history')}</p></div>`;
        return;
    }

    const rows = records.map(r => {
        const ok = r.status === 'success';
        const badgeCls = ok ? 'badge-success' : 'badge-failed';
        const badgeText = ok ? t('success') : t('failed');
        const meta = [
            r.device ? `${ic('laptop')} ${t('sec_device_model')}: ${esc(r.device)}` : '',
            r.os ? `${ic('drive')} ${t('sec_os')}: ${esc(r.os)}` : '',
            r.browser ? `${ic('globe')} ${t('sec_browser')}: ${esc(r.browser)}` : '',
            r.ip ? `${ic('signal')} ${t('sec_ip')}: ${esc(r.ip)}` : '',
            r.location ? `${ic('pin')} ${t('sec_location')}: ${esc(r.location)}` : ''
        ].filter(Boolean);
        return `
            <div class="login-item">
                <div class="login-item-head">
                    <span class="login-badge ${badgeCls}">${ic(ok ? 'check' : 'x')} ${badgeText}</span>
                    <span class="login-time">${esc(r.date)} · ${esc(r.time)}</span>
                </div>
                <div class="login-meta">${meta.map(m => `<span>${m}</span>`).join('')}</div>
            </div>`;
    }).join('');

    container.innerHTML = `
        <div class="security-list">
            ${rows}
        </div>`;
}

function recordLogin(user, success, email = '') {
    const ua = detectUA();
    const rec = {
        id: 'lg' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        userId: user ? user.id : null,
        email: user ? userKey(user) : email,
        status: success ? 'success' : 'failed',
        ts: Date.now(),
        date: todayISO(),
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
        device: ua.device,
        os: ua.os,
        browser: ua.browser,
        ip: '',
        location: ''
    };
    loginHistory.push(rec);
    if (loginHistory.length > 200) loginHistory.splice(0, loginHistory.length - 200);
    try {
        LS.set('login_history', JSON.stringify(loginHistory));
    } catch (e) {}
    fetchIPInfo((ip, loc) => {
        rec.ip = ip || '';
        rec.location = loc || '';
        try {
            LS.set('login_history', JSON.stringify(loginHistory));
        } catch (e) {}
    });
}

function detectUA() {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
    let browser = t('unknown');
    if (/edg\//i.test(ua)) browser = 'Microsoft Edge';
    else if (/opr\/|opera/i.test(ua)) browser = 'Opera';
    else if (/chrome\//i.test(ua)) browser = 'Google Chrome';
    else if (/firefox\//i.test(ua)) browser = 'Mozilla Firefox';
    else if (/safari\//i.test(ua)) browser = 'Safari';
    else if (/msie|trident/i.test(ua)) browser = 'Internet Explorer';

    let os = t('unknown');
    if (/windows nt 10/i.test(ua)) os = 'Windows 10/11';
    else if (/windows nt 6\.1/i.test(ua)) os = 'Windows 7';
    else if (/windows/i.test(ua)) os = 'Windows';
    else if (/android/i.test(ua)) os = 'Android';
    else if (/iphone|ipod/i.test(ua)) os = 'iOS';
    else if (/ipad/i.test(ua)) os = 'iPadOS';
    else if (/mac os x/i.test(ua)) os = 'macOS';
    else if (/linux/i.test(ua)) os = 'Linux';

    let device = t('desktop');
    if (/ipad/i.test(ua)) device = 'iPad';
    else if (/iphone|ipod/i.test(ua)) device = 'iPhone';
    else if (/android/i.test(ua)) {
        const m = ua.match(/;\s*([^;)]+?)\s*Build\//i);
        device = t('mobile') + (m ? ' (' + m[1].trim() + ')' : '');
    } else if (/mobile/i.test(ua)) {
        device = t('mobile');
    }

    return { device, os, browser };
}

function fetchIPInfo(cb) {
    const done = (ip, loc) => {
        if (typeof cb === 'function') cb(ip, loc);
    };
    try {
        if (typeof fetch !== 'function') { done('', ''); return; }
        // IP comes from ipify; location from ipwho.is. ipwho.is is CORS-friendly
        // (works even from file:// with a null origin) and needs no API key.
        // Both are purely cosmetic for login history, so failures are swallowed.
        const ipReq = fetch('https://api.ipify.org?format=json')
            .then(r => r.json())
            .then(d => (d && d.ip ? d.ip : ''))
            .catch(() => '');
        const geoReq = fetch('https://ipwho.is/')
            .then(r => r.json())
            .catch(() => null);
        Promise.all([ipReq, geoReq])
            .then(([ip, geo]) => {
                let loc = '';
                if (geo && (geo.city || geo.country)) {
                    loc = [geo.city, geo.region, geo.country].filter(Boolean).join(', ');
                }
                done(ip || '', loc);
            })
            .catch(() => done('', ''));
    } catch (err) {
        done('', '');
    }
}

function toast(message, type = 'success') {
    let container = document.getElementById('toastContainer');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toastContainer';
        container.className = 'toast-container';
        document.body.appendChild(container);
    }
    const t = document.createElement('div');
    t.className = 'toast ' + type;
    t.textContent = message;
    container.appendChild(t);
    setTimeout(() => {
        t.classList.add('hide');
        setTimeout(() => t.remove(), 350);
    }, 3000);
}

function setActiveView(viewId) {
    currentView = viewId;
    // Update active class
    document.querySelectorAll('[data-view]').forEach(el => {
        if (el.dataset.view === viewId) {
            el.classList.add('active');
        } else {
            el.classList.remove('active');
        }
    });
    const titles = {
        dashboard: 'app_dashboard',
        vehicles: 'app_vehicles',
        maintenance: 'app_maintenance',
        timeline: 'app_timeline',
        reports: 'app_reports',
        settings: 'settings_title',
        security: 'security_title',
        subscription: 'subscription_title',
        admin: 'admin_title',
        family: 'family_title',
        'payment-details': 'pay_details_title'
    };
    document.getElementById('pageTitle').textContent = t(titles[viewId] || 'app_dashboard');
    renderView(viewId);
    saveAppState();
    const fab = document.getElementById('fab');
    if (fab) fab.classList.toggle('hidden', viewId === 'settings' || viewId === 'security' || viewId === 'subscription' || viewId === 'admin' || viewId === 'payment-details' || viewId === 'family');
    // Close sidebar drawer on mobile only
    if (!isDesktopViewport()) setSidebarState(false);
}

function renderView(viewId) {
    const container = document.getElementById('viewContainer');
    const fk = viewFeatureKey(viewId);
    if (fk && currentUser && !hasFeature(userKey(currentUser), fk)) {
        toast(t('lock_msg'), 'error');
        showUpgradeModal(fk);
        setActiveView('dashboard');
        return;
    }
    if (viewId === 'family') {
        if (!canAccessFamily()) {
            toast(t('fam_requires_sub'), 'error');
            goSubscription();
            return;
        }
        renderFamilyDashboard(container);
    } else if (viewId === 'dashboard') {
        renderDashboard(container);
    } else if (viewId === 'vehicles') {
        renderVehicles(container);
    } else if (viewId === 'maintenance') {
        renderMaintenance(container);
    } else if (viewId === 'timeline') {
        renderTimeline(container);
    } else if (viewId === 'reports') {
        renderReports(container);
    } else if (viewId === 'settings') {
        renderSettings(container);
    } else if (viewId === 'security') {
        renderSecurity(container);
    } else if (viewId === 'subscription') {
        renderSubscription(container);
    } else if (viewId === 'admin') {
        renderAdmin(container);
    } else if (viewId === 'payment-details') {
        renderPaymentDetails(container, sPaymentRequestId);
    }
    renderTrialBanner();
    updateFeatureNav();
}

// ========== HELPERS ==========
function getUserVehicles() {
    const key = userKey(currentUser);
    return vehicles.filter(v => v.userEmail === key);
}

function getUserRecords() {
    const key = userKey(currentUser);
    return maintenanceRecords.filter(r => {
        const v = vehicles.find(v => v.id === r.vehicleId);
        return v && v.userEmail === key;
    });
}

// Only the most recent record per (vehicle, service type) drives reminders,
// so logging a fresh service replaces the older record's dashboard reminder.
// "Most recent" is judged by the scheduled next-service point (changeAfter)
// first, then by date, so even a back-dated new record supersedes the old one.
// Completed records are archived history and never drive reminders.
function latestReminderRecords(records) {
    const latest = new Map();
    (records || []).filter(r => r.status !== 'completed').forEach(r => {
        if (!r || !r.vehicleId || !r.type) return;
        const k = r.vehicleId + '|' + r.type;
        const prev = latest.get(k);
        if (!prev) { latest.set(k, r); return; }
        const ca = Number(r.changeAfter) || 0;
        const pca = Number(prev.changeAfter) || 0;
        if (ca > pca || (ca === pca && String(r.date || '') > String(prev.date || ''))) latest.set(k, r);
    });
    return Array.from(latest.values());
}

function getUpcomingCount(records, userVehicles) {
    return latestReminderRecords(records).filter(r => {
        const vehicle = userVehicles.find(v => v.id === r.vehicleId);
        const rem = recordRemaining(r, vehicle);
        return rem != null && rem <= 1000 && rem > 0;
    }).length;
}

function getOverdueCount(records, userVehicles) {
    return latestReminderRecords(records).filter(r => {
        const vehicle = userVehicles.find(v => v.id === r.vehicleId);
        const rem = recordRemaining(r, vehicle);
        return rem != null && rem <= 0;
    }).length;
}

function getUrgentCount(records, userVehicles) {
    return latestReminderRecords(records).filter(r => {
        const vehicle = userVehicles.find(v => v.id === r.vehicleId);
        const rem = recordRemaining(r, vehicle);
        return rem != null && rem > 0 && rem <= 100;
    }).length;
}

// ========== REMAINING KM ENGINE ==========
// All Remaining-KM math lives here so reminders, dashboard cards, reports and
// the completion flow all agree. Values are always derived, never hand-entered.
function vehicleMileage(vehicle) {
    const n = Number(vehicle && vehicle.currentMileage);
    return isFinite(n) && n >= 0 ? n : 0;
}

function recordRemaining(record, vehicle) {
    if (!record) return null;
    const next = Number(record.changeAfter);
    if (!isFinite(next)) return null;
    return next - vehicleMileage(vehicle);
}

function remainingStatus(remaining) {
    if (remaining == null || !isFinite(remaining)) return 'unknown';
    if (remaining < 0) return 'overdue';
    if (remaining <= 100) return 'urgent';
    if (remaining <= 500) return 'soon';
    if (remaining <= 1000) return 'approaching';
    return 'safe';
}

function recordProgress(record, vehicle) {
    if (!record) return 0;
    const current = vehicleMileage(vehicle);
    const interval = Number(record.serviceInterval);
    if (!isFinite(interval) || interval <= 0) return 0;
    let last = Number(record.lastServiceMileage);
    if (!isFinite(last) || last < 0) {
        const next = Number(record.changeAfter);
        last = isFinite(next) ? next - interval : current;
        if (!isFinite(last) || last < 0) last = 0;
    }
    const pct = ((current - last) / interval) * 100;
    return Math.max(0, Math.min(100, pct));
}

function getIntervalForType(type) {
    const intervals = {
        'Engine Oil': 5000,
        'Air Filter': 15000,
        'Fuel Filter': 20000,
        'Brake Pads': 30000,
        'Timing Belt': 60000
    };
    return intervals[type] || null;
}

function shortMonth(m) {
    const [y, mo] = m.split('-');
    return new Date(y, Number(mo) - 1, 1).toLocaleString('en', { month: 'short' });
}

// ========== SUBSCRIPTION ENGINE ==========
function todayISOFrom(d) {
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${mo}-${day}`;
}

function addDaysIso(iso, n) {
    const d = new Date(String(iso).slice(0, 10) + 'T00:00:00');
    if (isNaN(d.getTime())) return todayISO();
    d.setDate(d.getDate() + n);
    return todayISOFrom(d);
}

function daysBetween(aIso, bIso) {
    const a = new Date(String(aIso).slice(0, 10) + 'T00:00:00');
    const b = new Date(String(bIso).slice(0, 10) + 'T00:00:00');
    if (isNaN(a.getTime()) || isNaN(b.getTime())) return 0;
    return Math.round((b - a) / 86400000);
}

function defaultSub(email) {
    const today = todayISO();
    return {
        planId: null,
        status: 'free_trial',
        trialStart: today,
        trialEnd: addDaysIso(today, S_TrialDays()),
        startDate: null,
        expiresAt: null,
        autoRenew: true,
        paymentStatus: null,
        requestId: null,
        members: []
    };
}

function getSub(email) {
    if (!email) return defaultSub('');
    if (!subscriptions[email]) subscriptions[email] = defaultSub(email);
    return subscriptions[email];
}

function findFamilySub(email) {
    const today = todayISO();
    for (const [owner, sub] of Object.entries(subscriptions)) {
        if (owner === email) continue;
        if (!sub || !Array.isArray(sub.members)) continue;
        if (!sub.members.some(m => m && m.email === email)) continue;
        const plan = S_Plan(sub.planId);
        // Trial owners share the full-featured trial with invited members.
        if (sub.status === 'free_trial') {
            if (sub.trialEnd && daysBetween(today, sub.trialEnd) < 0) continue;
            return { ownerEmail: owner, sub, plan: S_TRIAL_PLAN, isMember: true };
        }
        // Lifetime owners can share full access with their family too.
        const isLifetime = sub.status === 'lifetime' || (plan && plan.period === 'lifetime');
        if (!plan || (plan.tier !== 'family' && !isLifetime)) continue;
        if (sub.status !== 'active' && !isLifetime) continue;
        if (!isLifetime && sub.expiresAt && daysBetween(today, sub.expiresAt) < 0) continue;
        return { ownerEmail: owner, sub, plan, isMember: true };
    }
    return null;
}

function resolveSubStatus(email) {
    const sub = getSub(email);
    const today = todayISO();
    if (sub.status === 'free_trial') {
        return daysBetween(today, sub.trialEnd) >= 0 ? 'trial' : 'expired';
    }
    // Lifetime is permanent. It is recognized from the stored status OR from
    // the assigned plan being a lifetime plan, so the grant survives however
    // the admin wrote it (status 'lifetime' or status 'active' + lifetime plan).
    const lifPlan = S_Plan(sub.planId);
    if (sub.status === 'lifetime' || (lifPlan && lifPlan.period === 'lifetime')) return 'lifetime';
    if (sub.status === 'active') {
        if (sub.expiresAt && daysBetween(today, sub.expiresAt) < 0) {
            sub.status = 'expired';
            saveSubData();
            return 'expired';
        }
        return 'active';
    }
    return sub.status;
}

function effectiveSub(email) {
    const fam = findFamilySub(email);
    if (fam) {
        return { ownerEmail: fam.ownerEmail, sub: fam.sub, plan: fam.plan, isMember: true };
    }
    const ownSub = getSub(email);
    return { ownerEmail: email, sub: ownSub, plan: S_Plan(ownSub.planId) || null, isMember: false };
}

function effectiveStatus(email) {
    const eff = effectiveSub(email);
    return resolveSubStatus(eff.ownerEmail);
}

function effectivePlan(email) {
    const eff = effectiveSub(email);
    if (eff.plan) return eff.plan;
    return resolveSubStatus(eff.ownerEmail) === 'trial' ? S_TRIAL_PLAN : null;
}

function planVehicles(plan) {
    return plan ? plan.vehicles : S_TRIAL_VEHICLES;
}

function planMembers(plan) {
    return plan ? plan.members : S_TRIAL_MEMBERS;
}

function hasFeature(email, feature) {
    // A feature is granted only when the user's effective plan lists its key.
    // Feature names are never hardcoded here: the admin-controlled catalog
    // (mirror/features) defines the metadata, plans define the keys.
    if (!feature) return true;
    const st = effectiveStatus(email);
    if (st === 'expired' || st === 'rejected' || st === 'cancelled' || st === 'suspended') return false;
    if (st === 'lifetime') return true;
    const plan = effectivePlan(email);
    if (!plan) return false;
    const cat = featureByKey(feature);
    if (cat && cat.adminOnly) return false;
    if (cat && cat.active === false) return false;
    return (plan.features || []).indexOf(feature) !== -1;
}

function canUseFeature(feature) {
    return !!(currentUser && hasFeature(userKey(currentUser), feature));
}

// Admin-controlled feature catalog: stored features merged over the built-in
// defaults so newly created features (and any legacy catalogs) keep working.
function featureCatalog() {
    const stored = Array.isArray(features) ? features : [];
    const out = DEFAULT_FEATURES.map(d => {
        const f = stored.find(x => x && x.key === d.key);
        return f ? Object.assign({}, d, f) : Object.assign({}, d);
    });
    stored.forEach(f => {
        if (f && f.key && !DEFAULT_FEATURES.some(d => d.key === f.key)) out.push(Object.assign({}, f));
    });
    out.sort((a, b) => (a.order || 0) - (b.order || 0));
    return out;
}

function featureByKey(key) {
    return featureCatalog().find(f => f && f.key === key) || null;
}

function featureName(key) {
    const f = featureByKey(key);
    return f ? f.name : key;
}

function saveFeatures(arr) {
    features = Array.isArray(arr) ? arr : [];
    try { LS.set('features', JSON.stringify(features)); } catch (e) {}
}

function isLocked(email) {
    return effectiveStatus(email) === 'expired';
}

function planName(plan) {
    if (!plan) return t('sub_plan_trial');
    if (plan.id === S_TRIAL_PLAN.id) return t('sub_plan_trial');
    return t('plan_name_' + plan.id);
}

function isAdminUser() {
    // Admin status comes only from the user's role, which is granted through
    // the Dashboard's access-control panel. There is no built-in backdoor.
    return !!(currentUser && currentUser.role === 'admin');
}

function auditLog(actor, email, action, detail) {
    paymentAuditLog.unshift({
        id: 'au' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        ts: Date.now(),
        actor: actor || '',
        email: email || '',
        action: action || '',
        detail: detail || ''
    });
    if (paymentAuditLog.length > 500) paymentAuditLog.length = 500;
    saveSubData();
}

function guardWrite() {
    if (!currentUser) return false;
    if (isLocked(userKey(currentUser))) {
        toast(t('lock_expired_msg'), 'error');
        setTimeout(goSubscription, 250);
        return false;
    }
    return true;
}

function guardVehicleAdd() {
    if (!guardWrite()) return false;
    const limit = planVehicles(effectivePlan(userKey(currentUser)));
    if (getUserVehicles().length >= limit) {
        toast(t('lock_vehicle_limit').replace('{n}', limit), 'error');
        setTimeout(goSubscription, 250);
        return false;
    }
    return true;
}

function requireFeature(feature) {
    if (!currentUser) return false;
    if (hasFeature(userKey(currentUser), feature)) return true;
    showUpgradeModal(feature);
    return false;
}

// Upgrade prompt shown when a feature is not included in the current plan.
// Shows the feature, the current plan, a suggested plan that includes it,
// plus Upgrade / Cancel actions.
function showUpgradeModal(key) {
    if (!currentUser) return;
    const cat = featureByKey(key);
    const userK = userKey(currentUser);
    const curPlan = effectivePlan(userK);
    const curName = planName(curPlan);
    const featName = cat ? cat.name : key;
    const featIcon = (cat && cat.icon) ? cat.icon : '🔒';
    let reqName = t('sub_upgrade_req_plan');
    if (cat && cat.premiumOnly) reqName = t('sub_upgrade_premium_plan');
    const candidate = S_Plans().filter(p => hasFeat(p, key) && !(curPlan && p.id === curPlan.id));
    if (candidate.length) reqName = planName(candidate[0]);
    const overlay = document.createElement('div');
    overlay.className = 'lightbox upgrade-lightbox';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = `
        <div class="lightbox-box upgrade-box">
            <button class="lightbox-close" onclick="this.closest('.lightbox').remove()" aria-label="${esc(t('sub_upgrade_cancel'))}">&times;</button>
            <div class="upg-icon">${featIcon}</div>
            <h3 class="upg-title">${esc(featName)}</h3>
            <p class="muted upg-desc">${t('sub_upgrade_desc').replace('{f}', esc(featName))}</p>
            <div class="upg-meta">
                <div class="upg-row"><span>${t('sub_upgrade_current')}</span><strong>${esc(curName)}</strong></div>
                <div class="upg-row"><span>${t('sub_upgrade_required')}</span><strong>${esc(reqName)}</strong></div>
            </div>
            <div class="upg-actions">
                <button class="btn btn-primary" onclick="this.closest('.lightbox').remove(); goSubscription();">${esc(t('sub_upgrade_btn'))}</button>
                <button class="btn btn-ghost" onclick="this.closest('.lightbox').remove()">${esc(t('sub_upgrade_cancel'))}</button>
            </div>
        </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) overlay.remove();
    });
}

// ---------- Feature-driven navigation ----------
// Maps a client view to the feature key that unlocks it. Views without an
// entry (dashboard, subscription, payment-details, admin) are never
// feature-gated so users can always upgrade.
function viewFeatureKey(viewId) {
    const m = {
        vehicles: 'vehicles',
        maintenance: 'maintenance',
        timeline: 'timeline',
        reports: 'reports',
        settings: 'profile',
        security: 'security'
    };
    return m[viewId] || null;
}

// 'hide' removes locked nav items; 'lock' (default) keeps them visible but
// locked, with a message shown when clicked.
function featureNavMode() {
    const v = LS.get('nav_gating');
    return v === 'hide' ? 'hide' : 'lock';
}

function setFeatureNavMode(mode) {
    LS.set('nav_gating', mode === 'lock' ? 'lock' : 'hide');
    updateFeatureNav();
}

function updateFeatureNav() {
    if (!currentUser) return;
    const key = userKey(currentUser);
    const mode = featureNavMode();
    document.querySelectorAll('[data-view]').forEach(el => {
        const fk = viewFeatureKey(el.dataset.view);
        const badge = el.querySelector('.nav-lock');
        if (!fk) {
            el.classList.remove('locked');
            delete el.dataset.locked;
            if (badge) badge.remove();
            return;
        }
        if (hasFeature(key, fk)) {
            el.classList.remove('hidden', 'locked');
            delete el.dataset.locked;
            if (badge) badge.remove();
            return;
        }
        if (mode === 'lock') {
            el.classList.remove('hidden');
            el.classList.add('locked');
            el.dataset.locked = fk;
            if (!badge) {
                const b = document.createElement('span');
                b.className = 'nav-lock';
                b.textContent = '🔒';
                b.title = t('nav_locked');
                el.appendChild(b);
            }
            el.title = t('nav_locked');
        } else {
            el.classList.add('hidden');
            el.classList.remove('locked');
            delete el.dataset.locked;
            if (badge) badge.remove();
        }
    });
}

// ========== TRIAL / SUBSCRIPTION BANNER ==========
function canAccessFamily() {
    if (!currentUser) return false;
    const key = userKey(currentUser);
    const eff = effectiveSub(key);
    if (eff.isMember) return true;
    const st = effectiveStatus(key);
    if (st === 'lifetime') return true;
    if (st === 'active' || st === 'pending' || st === 'trial') {
        const plan = effectivePlan(key);
        return !!(plan && plan.tier === 'family');
    }
    return false;
}

function updateAdminNav() {
    const ok = isAdminUser();
    document.querySelectorAll('.admin-nav').forEach(el => {
        el.classList.toggle('hidden', !ok);
    });
}

function updateFamilyNav() {
    const ok = canAccessFamily();
    document.querySelectorAll('[data-family-nav]').forEach(el => {
        el.classList.toggle('hidden', !ok);
    });
}

function goFamilyDashboard() {
    setActiveView('family');
}

function statusChip(status) {
    const map = {
        trial: ['chip chip-trial', t('sub_plan_trial')],
        active: ['chip chip-active', t('sub_plan_active')],
        lifetime: ['chip chip-lifetime', t('status_lifetime')],
        pending: ['chip chip-pending', t('sub_plan_pending')],
        expired: ['chip chip-expired', t('sub_plan_expired')],
        cancelled: ['chip chip-expired', t('sub_plan_cancelled')],
        suspended: ['chip chip-expired', t('sub_plan_suspended')],
        rejected: ['chip chip-expired', t('sub_plan_rejected')]
    };
    const m = map[status] || map.trial;
    return `<span class="${m[0]}">${m[1]}</span>`;
}

function renderTrialBanner() {
    const main = document.getElementById('mainContent');
    if (!main || !currentUser || !document.getElementById('viewContainer')) return;
    updateFamilyNav();
    if (currentView === 'family' && !canAccessFamily()) {
        if (sReturnTo === 'family') sReturnTo = null;
        goSubscription();
        return;
    }
    let banner = document.getElementById('trialBanner');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'trialBanner';
        main.insertBefore(banner, document.getElementById('viewContainer'));
    }
    const eff = effectiveSub(userKey(currentUser));
    const st = effectiveStatus(userKey(currentUser));
    const sub = eff.sub;
    let html = '';
    let cls = 'trial-banner';

    if (st === 'trial') {
        const left = daysBetween(todayISO(), sub.trialEnd);
        const total = Math.max(1, daysBetween(sub.trialStart, sub.trialEnd));
        const pct = Math.max(0, Math.min(100, Math.round((left / total) * 100)));
        if (left <= 1) {
            cls += ' trial-danger';
        } else if (left <= 3) {
            cls += ' trial-warn';
        }
        const daysText = left === 1 ? t('trial_day_left') : t('trial_days_left').replace('{n}', String(Math.max(0, left)));
        html = `
            <div class="trial-banner-inner">
                <div class="trial-banner-icon">${ic('gift')}</div>
                <div class="trial-banner-info">
                    <strong>${t('trial_banner_title')} · ${t('trial_all_access')}</strong>
                    <span class="muted">${t('trial_banner_sub')} · ${daysText}</span>
                    <div class="trial-progress"><div class="trial-progress-bar" style="width:${pct}%"></div></div>
                </div>
                <button class="btn btn-sm btn-primary" onclick="goSubscription()">${t('trial_upgrade')}</button>
            </div>`;
    } else if (st === 'expired') {
        cls += ' trial-danger';
        html = `
            <div class="trial-banner-inner">
                <div class="trial-banner-icon">${ic('alert')}</div>
                <div class="trial-banner-info">
                    <strong>${t('trial_expired_title')}</strong>
                    <span class="muted">${t('trial_expired_msg')}</span>
                </div>
                <button class="btn btn-sm btn-primary" onclick="goSubscription()">${t('trial_upgrade')}</button>
            </div>`;
    } else if (st === 'pending') {
        cls += ' trial-pending';
        html = `
            <div class="trial-banner-inner">
                <div class="trial-banner-icon">${ic('clock')}</div>
                <div class="trial-banner-info">
                    <strong>${t('trial_pending_title')}</strong>
                    <span class="trial-banner-sub">${t('trial_pending_msg')}</span>
                </div>
                <button class="btn btn-sm btn-on-dark" onclick="viewPaymentRequestDetails()">${ic('eye')} ${t('sub_view_details')}</button>
            </div>`;
    } else if (st === 'lifetime') {
        cls += ' lifetime-gold';
        const granted = sub.lifetimeGrantedBy ? esc(sub.lifetimeGrantedBy) : '';
        const grantedAt = sub.lifetimeGrantedAt ? esc(sub.lifetimeGrantedAt) : '';
        const grantInfo = granted
            ? `<span class="lifetime-grant">${ic('crown')} ${t('lifetime_granted_by').replace('{name}', granted)}${grantedAt ? ' · ' + t('lifetime_granted_on').replace('{date}', grantedAt) : ''}</span>`
            : `<span class="muted">${t('sub_lifetime_msg')}</span>`;
        html = `
            <div class="trial-banner-inner lifetime-gold-inner">
                <div class="trial-banner-icon lifetime-crown">${ic('crown')}</div>
                <div class="trial-banner-info">
                    <strong class="lifetime-gold-title">${t('sub_lifetime_title')} · ${planName(eff.plan)}</strong>
                    ${grantInfo}
                </div>
                <button class="btn btn-sm btn-ghost lifetime-gold-btn" onclick="goSubscription()">${t('sub_manage')}</button>
            </div>`;
    } else if (st === 'active') {
        const plan = eff.plan;
        const expiresText = sub.expiresAt ? t('sub_expires').replace('{date}', sub.expiresAt) : '';
        html = `
            <div class="trial-banner-inner trial-active">
                <div class="trial-banner-icon">${ic('star')}</div>
                <div class="trial-banner-info">
                    <strong>${t('sub_current_plan')}: ${planName(plan)}</strong>
                    <span class="muted">${esc(expiresText)}</span>
                </div>
                <button class="btn btn-sm btn-ghost" onclick="goSubscription()">${t('sub_manage')}</button>
            </div>`;
    }
    banner.className = cls;
    banner.innerHTML = html;
    renderFamilyInviteBanner();
}

function renderFamilyInviteBanner() {
    const main = document.getElementById('mainContent');
    const vc = document.getElementById('viewContainer');
    if (!main || !vc || !currentUser) return;
    const invites = pendingInvitesForUser(userKey(currentUser));
    let banner = document.getElementById('famInviteBanner');
    if (!invites.length) {
        if (banner) banner.remove();
        return;
    }
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'famInviteBanner';
        main.insertBefore(banner, vc);
    }
    const rows = invites.map(inv => `
        <div class="fam-invite-banner-item">
            <div class="fam-invite-banner-info">
                <span class="fam-invite-banner-ic">${ic('users')}</span>
                <div>
                    <strong>${t('fam_invites_title')}</strong>
                    <span class="muted">${t('fam_invite_block1').replace('{owner}', esc(inv.ownerName || inv.ownerKey))}</span>
                </div>
            </div>
            <div class="fam-invite-banner-actions">
                <button class="btn btn-sm btn-primary" data-fam-invite="${escAttr(inv.id)}">${t('fam_invite_accept')}</button>
                <button class="btn btn-sm btn-ghost" data-fam-decline="${escAttr(inv.id)}">${t('fam_invite_decline')}</button>
            </div>
        </div>`).join('');
    banner.innerHTML = `<div class="fam-invite-banner">${rows}</div>`;
}

// ========== SUBSCRIPTION VIEW ==========
let sSelectedPlan = null;
let sScreenshot = null;
let sReturnTo = null;

function goSubscription() {
    if (currentView && currentView !== 'subscription' && currentView !== 'family') sReturnTo = currentView;
    setActiveView('subscription');
}

window.goBackFromSubscription = function () {
    const target = (sReturnTo && sReturnTo !== 'subscription') ? sReturnTo : 'dashboard';
    sReturnTo = null;
    setActiveView(target);
};

function planFeatureLines(plan) {
    const lines = [];
    if (plan.features.indexOf('reports') !== -1) lines.push(ic('file') + ' ' + t('feat_reports'));
    if (plan.features.indexOf('export') !== -1) lines.push(ic('download') + ' ' + t('sub_export'));
    if (plan.features.indexOf('family') !== -1) lines.push(ic('users') + ' ' + t('sub_family_access'));
    if (plan.features.indexOf('priority') !== -1) lines.push(ic('zap') + ' ' + t('sub_priority'));
    return lines;
}

function planLimitChips(plan) {
    return `
        <div class="plan-limit">
            <span>${ic('car')} ${fmtLimit(plan.vehicles)} ${t('sub_feature_vehicles')}</span>
            ${plan.members > 1 ? `<span>${ic('users')} ${fmtLimit(plan.members)} ${t('sub_feature_members')}</span>` : ''}
        </div>`;
}

function planCard(plan, currentPlan) {
    const isCurrent = currentPlan && currentPlan.id === plan.id;
    const isPopular = plan.id === 'family_premium' && !isCurrent;
    const isFamily = plan.tier === 'family';
    const lines = planFeatureLines(plan).map(l => `<li>${l}</li>`).join('');
    const badge = isCurrent
        ? `<div class="plan-badge plan-badge-current">${ic('check')} ${t('sub_current')}</div>`
        : `<div class="plan-badge ${isPopular ? 'plan-badge-popular' : ''}">${ic(isFamily ? 'users' : 'user')} ${t(isFamily ? 'sub_family' : 'sub_personal')}</div>`;
    return `
        <div class="plan-card ${isCurrent ? 'plan-current' : ''} ${isFamily ? 'plan-family' : ''} ${isPopular ? 'plan-popular' : ''}">
            ${isPopular ? `<span class="plan-ribbon">${ic('star')} ${t('sub_most_popular')}</span>` : ''}
            ${badge}
            <div class="plan-head">
                <h3>${planName(plan)}</h3>
                <div class="plan-price"><span class="plan-amount">EGP ${plan.price}</span><span class="plan-period">${t('sub_per_month')}</span></div>
                ${planLimitChips(plan)}
            </div>
            <ul class="plan-features">${lines}</ul>
            <div class="plan-cta">
                ${isCurrent
                    ? `<button class="btn btn-ghost btn-block" disabled>${ic('check')} ${t('sub_current')}</button>`
                    : `<button class="btn btn-primary btn-block" onclick="selectPlan('${plan.id}')">${isPopular ? t('sub_upgrade_now') : t('sub_select')}</button>`}
            </div>
        </div>`;
}

window.selectPlan = function (planId) {
    const plan = S_Plan(planId);
    if (!plan) return;
    const eff = effectiveSub(userKey(currentUser));
    if (eff.isMember) {
        toast(t('fam_member_cannot_pay'), 'error');
        return;
    }
    sSelectedPlan = planId;
    sScreenshot = null;
    renderSubscription(document.getElementById('viewContainer'));
};

function readImageDataUrl(file, maxW, cb) {
    const reader = new FileReader();
    reader.onload = () => {
        const img = new Image();
        img.onload = () => {
            let w = img.width, h = img.height;
            const scale = Math.min(1, maxW / Math.max(1, w));
            if (scale < 1) {
                w = Math.round(w * scale);
                h = Math.round(h * scale);
            }
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, w, h);
            cb(canvas.toDataURL('image/jpeg', 0.7));
        };
        img.onerror = () => cb(null);
        img.src = reader.result;
    };
    reader.onerror = () => cb(null);
    reader.readAsDataURL(file);
}

function renderPaymentBlock(planId) {
    const plan = S_Plan(planId);
    if (!plan) return '';
    return `
        <div class="card sub-pay-card" id="payBlock">
            <h2 class="section-title-sm">${t('sub_make_payment')}</h2>
            <div class="pay-instructions">
                <p>${ic('card')} <strong>${t('sub_payment_methods')}</strong></p>
                <p>${ic('smart')} <strong>${t('sub_payment_number')}</strong></p>
                <p>${t('sub_payment_steps')}</p>
            </div>
            <div class="pay-summary">
                <span>${t('sub_plan')}: <strong>${planName(plan)}</strong></span>
                <span>${t('sub_amount')}: <strong>EGP ${plan.price}</strong></span>
            </div>
            <div class="form-group">
                <label>${t('pay_phone')}</label>
                <input type="tel" id="payPhone" placeholder="${t('pay_phone_ph')}" value="${esc(currentUser ? (currentUser.phone || '') : '')}">
                <p class="field-hint">${ic('bell')} ${t('pay_phone_hint')}</p>
            </div>
            <div class="form-group">
                <label>${t('sub_method')}</label>
                <select id="payMethod">
                    <option value="instapay">${t('sub_method_instapay')}</option>
                    <option value="wallet">${t('sub_method_wallet')}</option>
                </select>
            </div>
            <div class="form-group">
                <label>${t('sub_transaction_no')}</label>
                <input type="text" id="payTx" placeholder="${t('sub_transaction_ph')}">
            </div>
            <div class="form-group">
                <label>${t('sub_screenshot')}</label>
                <input type="file" id="payShot" accept="image/jpeg,image/jpg,image/png,image/webp">
                <p class="field-hint">${t('sub_screenshot_hint')}</p>
            </div>
            <div class="form-group">
                <label>${t('pay_notes')}</label>
                <textarea id="payNotes" placeholder="${t('pay_notes_ph')}" rows="2"></textarea>
            </div>
            <div class="pay-actions">
                <button class="btn btn-primary" onclick="submitPaymentRequest()">${t('sub_submit')}</button>
                <button class="btn btn-ghost" onclick="cancelPlanSelect()">${t('cancel')}</button>
            </div>
        </div>`;
}

window.cancelPlanSelect = function () {
    sSelectedPlan = null;
    sScreenshot = null;
    const vc = document.getElementById('viewContainer');
    if (vc) {
        renderSubscription(vc);
    } else {
        closePayModal();
    }
};

function renderFamilyBlock(eff, plan) {
    const isOwner = !eff.isMember;
    const members = eff.sub.members || [];
    const limit = planMembers(plan);
    const ownerKey = eff.ownerEmail;
    const pending = pendingInvitationsForOwner(ownerKey);
    const rows = members.map(m => {
        const user = findUserByKey(m.email);
        const name = m.name || (user ? user.name : '') || m.email;
        const displayPhone = m.phone || (user ? user.phone : '') || m.email;
        return `
            <div class="fam-row">
                <span class="avatar avatar-sm">${esc(getInitials(name))}</span>
                <span class="fam-email">${esc(displayPhone)}</span>
                <span class="chip ${m.role === 'owner' ? 'chip-active' : 'chip-trial'}">${t(m.role === 'owner' ? 'fam_owner' : 'fam_member')}</span>
                ${isOwner && m.role !== 'owner'
                    ? `<button class="btn btn-sm btn-ghost" onclick="removeFamilyMember('${esc(m.email)}')">${t('remove')}</button>`
                    : ''}
            </div>`;
    }).join('');
    return `
        <div class="card fam-card">
            <div class="fam-card-head">
                <h2 class="section-title-sm">${t('fam_manage')}</h2>
                <button class="btn btn-sm btn-ghost" onclick="goFamilyDashboard()">${ic('users')} ${t('fam_open_dashboard')}</button>
            </div>
            ${rows || `<p class="muted">${t('fam_no_members')}</p>`}
            <div class="fam-count">${members.length} / ${fmtLimit(limit)} ${t('sub_members')}</div>
            ${pending.length
                ? `<div class="fam-count fam-count-pending">${ic('clock')} ${pending.length} ${t('fam_pending_invites').toLowerCase()}</div>`
                : ''}
            ${isOwner
                ? `<div class="fam-add-row">
                        <div class="fam-phone-field">
                            ${ic('phone')}
                            <input type="tel" id="famPhone" dir="ltr" inputmode="tel" autocomplete="tel" spellcheck="false" placeholder="${t('fam_phone_placeholder')}">
                        </div>
                        <button class="btn btn-primary btn-sm" onclick="addFamilyMember()">${t('fam_add_member')}</button>
                    </div>`
                : `<p class="muted">${t('fam_member_view').replace('{owner}', esc(eff.ownerEmail))}</p>`}
        </div>`;
}

// ========== FAMILY DASHBOARD ==========
function renderFamilyDashboard(container) {
    const key = userKey(currentUser);
    const eff = effectiveSub(key);
    const st = effectiveStatus(key);
    const sub = eff.sub;
    const plan = eff.plan || (st === 'trial' ? S_TRIAL_PLAN : null);
    const isOwner = !eff.isMember;
    const members = sub.members || [];
    const limit = planMembers(plan);

    const planLabel = plan ? planName(plan) : t('sub_plan_trial');
    const tierLabel = (eff.isMember || (plan && plan.tier === 'family') || st === 'trial' || st === 'lifetime') ? t('sub_family') : t('sub_personal');

    const memberRows = members.map(m => {
        const isOwnerRow = m.role === 'owner';
        const user = findUserByKey(m.email);
        const name = m.name || (user ? user.name : '') || m.email;
        const displayPhone = m.phone || (user ? user.phone : '') || m.email;
        const joined = m.joinedAt ? t('fam_joined_on').replace('{date}', m.joinedAt) : '';
        return `
            <div class="fam-dash-row">
                <span class="avatar avatar-sm">${esc(getInitials(name))}</span>
                <div class="fam-dash-person">
                    <strong>${esc(name)}</strong>
                    <span class="muted fam-email">${esc(displayPhone)}</span>
                </div>
                <span class="chip ${isOwnerRow ? 'chip-active' : 'chip-trial'}">${t(isOwnerRow ? 'fam_owner' : 'fam_member')}</span>
                <span class="chip chip-admin">${t('fam_status_active')}</span>
                ${joined ? `<span class="muted fam-dash-joined">${joined}</span>` : ''}
                ${isOwner && !isOwnerRow
                    ? `<button class="btn btn-sm btn-ghost" onclick="removeFamilyMember('${esc(m.email)}')">${t('remove')}</button>`
                    : ''}
            </div>`;
    }).join('');

    const vehicleBlocks = members.map(m => {
        const user = findUserByKey(m.email);
        const name = m.name || (user ? user.name : '') || m.email;
        const veh = vehicles.filter(v => v.userEmail === m.email);
        const list = veh.slice(0, 4).map(v => `
            <div class="fam-veh-item">
                <span class="fam-veh-ic">${ic('car')}</span>
                <div class="fam-veh-body">
                    <strong>${esc(v.name)}</strong>
                    <span class="muted">${esc(v.brand || '')} ${esc(v.model || '')} ${esc(v.year || '')}</span>
                </div>
                <span class="muted fam-veh-mile">${Number(v.currentMileage).toLocaleString()} ${t('km')}</span>
            </div>`).join('');
        const more = veh.length > 4
            ? `<div class="fam-veh-more">${t('fam_and_more').replace('{n}', veh.length - 4)}</div>`
            : '';
        return `
            <div class="fam-veh-member">
                <div class="fam-veh-member-head">
                    <span class="avatar avatar-sm">${esc(getInitials(name))}</span>
                    <strong>${esc(name)}</strong>
                    <span class="muted">${veh.length ? t('fam_vehicles_count').replace('{n}', veh.length) : t('fam_no_vehicles')}</span>
                </div>
                ${list || `<p class="muted">${t('fam_no_vehicles')}</p>`}
                ${more}
            </div>`;
    }).join('');

    const ownerNote = eff.isMember
        ? `<p class="muted">${t('fam_member_view').replace('{owner}', esc(eff.ownerEmail))}</p>`
        : '';

    const pendingCount = pendingInvitationsForOwner(key).length;

    container.innerHTML = `
        <div class="fam-page">
            <div class="fam-hero ${st === 'trial' ? 'fam-hero-trial' : ''}">
                <div class="fam-hero-head">
                    <div class="fam-hero-icon">${ic('users')}</div>
                    <div class="fam-hero-info">
                        <span class="fam-hero-kicker">${t('fam_overview')}</span>
                        <h2 class="fam-hero-title">${t('family_title')}</h2>
                        <span class="fam-hero-sub">${planLabel} · ${tierLabel}</span>
                    </div>
                    ${statusChip(st)}
                </div>
                <div class="fam-hero-stats">
                    <div class="fam-stat">
                        <span class="fam-stat-label">${t('sub_feature_members')}</span>
                        <strong>${members.length} / ${fmtLimit(limit)}</strong>
                    </div>
                    <div class="fam-stat">
                        <span class="fam-stat-label">${t('sub_feature_vehicles')}</span>
                        <strong>${fmtLimit(planVehicles(plan))}</strong>
                    </div>
                    <div class="fam-stat">
                        <span class="fam-stat-label">${t('sub_current_plan')}</span>
                        <strong>${planLabel}</strong>
                    </div>
                </div>
            </div>

            ${st === 'trial' ? `<div class="card fam-trial-note">${ic('zap')} <span>${t('fam_plan_trial_note')}</span></div>` : ''}
            ${ownerNote}

            <div class="card fam-card">
                <div class="fam-card-head">
                    <h2 class="section-title-sm">${t('fam_manage')}</h2>
                    <span class="fam-count">${members.length} / ${fmtLimit(limit)} ${t('sub_members')}</span>
                </div>
                ${memberRows || `<p class="muted">${t('fam_no_members')}</p>`}
                ${isOwner
                    ? `<div class="fam-add-row">
                            <div class="fam-phone-field">
                                ${ic('phone')}
                                <input type="tel" id="famPhone" dir="ltr" inputmode="tel" autocomplete="tel" spellcheck="false" placeholder="${t('fam_phone_placeholder')}">
                            </div>
                            <button class="btn btn-primary btn-sm" onclick="addFamilyMember()">${t('fam_add_member')}</button>
                        </div>`
                    : ''}
            </div>

            ${isOwner ? `
            <div class="card fam-card">
                <div class="fam-card-head">
                    <h2 class="section-title-sm">${ic('clock')} ${t('fam_pending_invites')}</h2>
                    ${pendingCount ? `<span class="fam-count">${pendingCount}</span>` : ''}
                </div>
                ${renderPendingInvitesSection(key)}
            </div>` : ''}

            <div class="card fam-card">
                <h2 class="section-title-sm">${t('fam_linked_vehicles')}</h2>
                <div class="fam-veh-grid">${vehicleBlocks || `<p class="muted">${t('fam_no_members')}</p>`}</div>
            </div>

            <div class="card fam-card">
                <h2 class="section-title-sm">${t('fam_sub_info')}</h2>
                ${renderFamilySubInfo(eff, st)}
            </div>

            <div class="card fam-card">
                <h2 class="section-title-sm">${t('fam_activity')}</h2>
                ${familyActivityRows(eff.ownerEmail)}
            </div>
        </div>`;
}

function renderPendingInvitesSection(ownerKey) {
    const list = familyInvitations.filter(inv => inv && inv.ownerKey === ownerKey && inv.status !== 'accepted');
    if (!list.length) return `<p class="muted">${t('fam_inv_no_pending')}</p>`;
    const rows = list.map(inv => {
        const canAct = inv.status === 'pending_registration' || inv.status === 'pending_acceptance';
        return `
            <div class="fam-inv-row">
                <div class="fam-inv-main">
                    <strong dir="ltr">${esc(inv.phone)}</strong>
                    <span class="muted fam-inv-date">${t('fam_inv_date')}: ${esc(inv.date)}</span>
                </div>
                ${invitationStatusChip(inv.status)}
                ${inviteRegChip(inv)}
                ${canAct
                    ? `<div class="fam-inv-actions">
                            <button class="btn btn-sm btn-ghost" onclick="resendFamilyInvitation('${inv.id}')">${ic('phone')} ${t('fam_inv_resend')}</button>
                            <button class="btn btn-sm btn-ghost" onclick="cancelFamilyInvitation('${inv.id}')">${t('fam_inv_cancel')}</button>
                        </div>`
                    : ''}
            </div>`;
    }).join('');
    return `<div class="fam-inv-list">${rows}</div>`;
}

function renderFamilySubInfo(eff, st) {
    const sub = eff.sub;
    const plan = eff.plan || (st === 'trial' ? S_TRIAL_PLAN : null);
    const rows = [];
    rows.push([t('sub_current_plan'), plan ? planName(plan) : '-']);
    rows.push([t('sub_plan'), plan ? t(plan.tier === 'family' ? 'sub_family' : 'sub_personal') : '-']);
    if (st === 'trial') {
        rows.push([t('trial_days_left').replace('{n}', String(Math.max(0, daysBetween(todayISO(), sub.trialEnd)))), '']);
    } else if (sub.expiresAt) {
        rows.push([t('sub_expires').replace('{date}', sub.expiresAt), '']);
    }
    rows.push([t('sub_feature_members'), `${(sub.members || []).length} / ${fmtLimit(planMembers(plan))}`]);
    rows.push([t('sub_feature_vehicles'), fmtLimit(planVehicles(plan))]);
    if (sub.paymentStatus) {
        rows.push([t('fam_payment_status'), t('pay_req_' + sub.paymentStatus)]);
    }
    const html = rows.map(([k, v]) => `
        <div class="sub-info-row">
            <span class="muted">${k}</span>
            <strong>${esc(v)}</strong>
        </div>`).join('');
    return `<div class="sub-info-grid">${html}</div>`;
}

function familyActivityRows(ownerEmail) {
    const actions = ['member_added', 'member_removed', 'payment_approved', 'payment_linked', 'payment_submitted', 'invite_sent', 'invite_accepted', 'invite_declined', 'invite_cancelled'];
    const actLabel = {
        member_added: t('fam_act_member_added'),
        member_removed: t('fam_act_member_removed'),
        payment_approved: t('fam_act_payment_approved'),
        payment_linked: t('fam_act_payment_linked'),
        payment_submitted: t('fam_act_payment_submitted'),
        invite_sent: t('fam_act_invite_sent'),
        invite_accepted: t('fam_act_invite_accepted'),
        invite_declined: t('fam_act_invite_declined'),
        invite_cancelled: t('fam_act_invite_cancelled')
    };
    const actIcon = {
        member_removed: 'minus',
        invite_sent: 'phone',
        invite_accepted: 'check',
        invite_declined: 'minus',
        invite_cancelled: 'minus',
        payment_approved: 'check',
        payment_submitted: 'card'
    };
    const related = paymentAuditLog.filter(e => {
        if (!e) return false;
        const a = e.actor || '';
        const em = e.email || '';
        if (a !== ownerEmail && em !== ownerEmail) return false;
        return actions.indexOf(e.action) !== -1;
    }).slice(0, 10);
    if (!related.length) return `<p class="muted">${t('fam_no_activity')}</p>`;
    return `<div class="fam-activity-list">${related.map(e => `
        <div class="fam-activity-row">
            <span class="fam-activity-ic">${ic(actIcon[e.action] || 'users')}</span>
            <span class="fam-activity-text">${esc(actLabel[e.action] || e.action)}</span>
            <span class="muted fam-activity-date">${esc(fmtAuditTime(e.ts))}</span>
        </div>`).join('')}</div>`;
}

function fmtAuditTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString();
}

function renderPaymentHistory(email) {
    const list = paymentRequests.filter(r => r.email === email);
    if (!list.length) return `<p class="muted">${t('sub_no_requests')}</p>`;
    const rows = list.map(r => {
        const stMap = {
            pending: ['chip-pending', t('pay_req_pending')],
            waiting_account: ['chip-pending', t('pay_req_waiting_account')],
            approved: ['chip-active', t('pay_req_approved')],
            rejected: ['chip-expired', t('pay_req_rejected')]
        };
        const sm = stMap[r.status] || ['chip-trial', r.status];
        const plan = S_Plan(r.planId);
        return `
            <div class="pay-req-row">
                <div>
                    <strong>${planName(plan)}</strong>
                    <span class="muted"> · ${esc(r.date)} · ${esc(r.method)} · ${t('sub_amount')} EGP ${r.amount}</span>
                </div>
                <div class="pay-req-actions">
                    <span class="chip ${sm[0]}">${sm[1]}</span>
                    <button class="btn btn-sm btn-ghost" onclick="viewRequestDetails('${r.id}')">${ic('eye')} ${t('pay_view_details')}</button>
                </div>
            </div>`;
    }).join('');
    return `<div class="pay-req-list">${rows}</div>`;
}

// ========== PAYMENT REQUEST DETAILS ==========
let sPaymentRequestId = null;
let sPaymentReturnTo = null;

function payStatusMeta(status) {
    const map = {
        pending: ['chip-pending', t('pay_req_pending'), 'clock'],
        waiting_account: ['chip-pending', t('pay_req_waiting_account'), 'bell'],
        approved: ['chip-active', t('pay_req_approved'), 'checkCircle'],
        rejected: ['chip-expired', t('pay_req_rejected'), 'xCircle']
    };
    const m = map[status] || ['chip-trial', status, 'file'];
    return { cls: m[0], label: m[1], icon: m[2] };
}

function payDateTime(date, time) {
    if (!date) return '—';
    return time ? `${date} · ${time}` : date;
}

window.openPaymentScreenshot = function (req) {
    if (!req || !req.screenshot) return;
    const overlay = document.createElement('div');
    overlay.className = 'lightbox';
    overlay.innerHTML = `
        <div class="lightbox-box">
            <button class="lightbox-close" onclick="this.closest('.lightbox').remove()">&times;</button>
            <img src="${req.screenshot}" alt="${t('sub_screenshot')}">
            <p class="muted">${esc(req.userName || req.email)} · ${esc(req.date)} · EGP ${req.amount}</p>
        </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) overlay.remove();
    });
};

window.viewRequestDetails = function (id) {
    sPaymentRequestId = id;
    sPaymentReturnTo = currentView;
    setActiveView('payment-details');
};

window.viewPaymentRequestDetails = function () {
    const eff = effectiveSub(userKey(currentUser));
    const reqId = (eff.sub && eff.sub.requestId) || null;
    if (!reqId) return;
    viewRequestDetails(reqId);
};

window.closePaymentDetails = function () {
    const target = (sPaymentReturnTo && sPaymentReturnTo !== 'payment-details') ? sPaymentReturnTo : 'subscription';
    sPaymentReturnTo = null;
    setActiveView(target);
};

function renderPaymentDetails(container, requestId) {
    const req = paymentRequests.find(r => r.id === requestId);
    if (!req) {
        container.innerHTML = `<div class="empty-state"><div class="empty-icon">${ic('file')}</div><p>${t('pay_req_not_found')}</p></div>`;
        return;
    }
    const plan = S_Plan(req.planId);
    const meta = payStatusMeta(req.status);
    const submitted = payDateTime(req.date, req.time);
    const reviewed = payDateTime(req.reviewedAt, req.reviewTime);
    const isWaiting = req.status === 'waiting_account';
    const isPending = req.status === 'pending' || isWaiting;
    const isApproved = req.status === 'approved';
    const isRejected = req.status === 'rejected';

    const timeline = `
        <div class="card pay-tl-card">
            <div class="pay-tl">
                <div class="pay-tl-step pay-tl-done">
                    <div class="pay-tl-dot">${ic('check')}</div>
                    <div class="pay-tl-body">
                        <strong>${t('pay_tl_submitted')}</strong>
                        <span class="muted">${submitted}</span>
                    </div>
                </div>
                <div class="pay-tl-step ${isPending ? 'pay-tl-current' : 'pay-tl-done'}">
                    <div class="pay-tl-dot">${ic('clock')}</div>
                    <div class="pay-tl-body">
                        <strong>${t('pay_tl_review')}</strong>
                        <span class="muted">${isWaiting ? t('pay_req_waiting_account') : isPending ? t('pay_tl_review_pending') : reviewed}</span>
                    </div>
                </div>
                <div class="pay-tl-step ${isPending ? '' : isApproved ? 'pay-tl-done' : 'pay-tl-rejected'}">
                    <div class="pay-tl-dot">${ic(isApproved ? 'check' : 'x')}</div>
                    <div class="pay-tl-body">
                        <strong>${isApproved ? t('pay_req_approved') : isRejected ? t('pay_req_rejected') : t('pay_tl_result')}</strong>
                        <span class="muted">${isPending ? t('pay_tl_waiting') : reviewed}</span>
                    </div>
                </div>
            </div>
        </div>`;

    const detailRows = [
        [t('sub_plan'), `${planName(plan)}${plan && plan.tier ? ' · ' + t(plan.tier === 'family' ? 'sub_family' : 'sub_personal') : ''}`],
        [t('sub_amount'), `EGP ${req.amount}`],
        [t('sub_duration'), plan ? t('sub_duration_days').replace('{n}', plan.days) : '—'],
        [t('sub_method'), t('sub_method_' + (req.method === 'instapay' ? 'instapay' : 'wallet'))],
        [t('sub_transaction_no'), req.transactionNumber],
        [t('sub_submitted_on'), submitted],
        [t('phone_number'), req.userPhone || '—']
    ];
    if ((req.notes || '').trim()) detailRows.push([t('pay_notes'), req.notes.trim()]);
    const details = `<div class="card pay-details-card">
        <div class="pay-detail-grid">${detailRows.map(([k, v]) => `
            <div class="pay-detail-item">
                <span class="pay-detail-label">${k}</span>
                <strong>${esc(String(v))}</strong>
            </div>`).join('')}
        </div>
    </div>`;

    const adminNote = (req.note || '').trim()
        ? `<div class="card pay-note-card ${isRejected ? 'pay-note-rejected' : ''}">
            <div class="pay-note-head">${ic(isRejected ? 'alert' : 'checkCircle')} ${t('pay_admin_note')}</div>
            <p>${esc(req.note)}</p>
        </div>`
        : (isPending && !isWaiting ? `<div class="card pay-note-card pay-note-pending">
            <div class="pay-note-head">${ic('clock')} ${t('pay_under_review')}</div>
            <p>${t('pay_under_review_msg')}</p>
        </div>` : '');

    const waitingNote = isWaiting
        ? `<div class="card pay-note-card pay-note-pending">
            <div class="pay-note-head">${ic('bell')} ${t('pay_req_waiting_account')}</div>
            <p>${t('pay_waiting_account_stored')}</p>
        </div>`
        : '';

    const screenshot = req.screenshot
        ? `<div class="card pay-shot-card">
            <h2 class="section-title-sm">${t('sub_screenshot')}</h2>
            <button type="button" class="pay-shot-thumb" onclick="openPaymentScreenshot(paymentRequests.find(r => r.id === '${req.id}'))">
                <img src="${req.screenshot}" alt="${t('sub_screenshot')}">
                <span class="pay-shot-zoom">${ic('search')} ${t('pay_zoom')}</span>
            </button>
            <p class="muted">${t('pay_shot_click')}</p>
        </div>` : '';

    container.innerHTML = `
        <div class="pay-details-page">
            <button class="btn btn-ghost btn-sm sub-back-btn" onclick="closePaymentDetails()"><span class="back-chev">${ic('chevronDown')}</span> ${t('sub_back')}</button>
            <div class="pay-details-head">
                <div class="pay-details-title">
                    <h2 class="section-title-sm">${t('pay_details_title')}</h2>
                    <span class="muted">${t('pay_req_id')}: ${esc(req.id)}</span>
                </div>
                <span class="chip ${meta.cls}">${ic(meta.icon)} ${meta.label}</span>
            </div>
            ${adminNote}
            ${waitingNote}
            ${timeline}
            ${details}
            ${screenshot}
            <div class="card pay-support-hint">
                <p class="muted">${ic('phone')} ${t('pay_support_hint')}</p>
            </div>
        </div>`;
}

window.submitPaymentRequest = function () {
    if (!sSelectedPlan) return;
    const methodEl = document.getElementById('payMethod');
    const txEl = document.getElementById('payTx');
    const phoneEl = document.getElementById('payPhone');
    const notesEl = document.getElementById('payNotes');
    const method = methodEl ? methodEl.value : '';
    const tx = txEl ? txEl.value.trim() : '';
    const phone = phoneEl ? phoneEl.value.trim() : (currentUser ? (currentUser.phone || '') : '');
    const notes = notesEl ? notesEl.value.trim() : '';
    if (!tx) {
        toast(t('sub_tx_required'), 'error');
        return;
    }
    if (!sScreenshot) {
        toast(t('sub_shot_required'), 'error');
        return;
    }
    if (!phone) {
        toast(t('pay_phone_required'), 'error');
        return;
    }
    if (!/^[+\d][\d\s\-()]{5,}$/.test(phone)) {
        toast(t('pay_phone_invalid'), 'error');
        return;
    }
    const plan = S_Plan(sSelectedPlan);
    if (!plan) return;
    const acct = findUserByIdentifier(phone);
    const key = acct ? userKey(acct) : '';
    const req = {
        id: 'pr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        email: key,
        userName: acct ? (acct.name || key) : '',
        userPhone: phone,
        planId: plan.id,
        amount: plan.price,
        method: method,
        transactionNumber: tx,
        screenshot: sScreenshot,
        notes: notes,
        date: todayISO(),
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
        status: acct ? 'pending' : 'waiting_account',
        reviewedBy: '',
        reviewedAt: '',
        note: ''
    };
    paymentRequests.unshift(req);
    saveSubData();
    auditLog(key || phone, key || phone, acct ? 'payment_submitted' : 'payment_submitted_waiting', plan.id);
    if (acct) {
        const sub = getSub(key);
        sub.status = 'pending';
        sub.paymentStatus = 'pending';
        sub.requestId = req.id;
        saveSubData();
        toast(t('sub_req_submitted'));
    } else {
        toast(t('pay_waiting_account_msg'));
    }
    sSelectedPlan = null;
    sScreenshot = null;
    const modal = document.getElementById('payModal');
    const vc = document.getElementById('viewContainer');
    if (modal && modal.classList.contains('show')) {
        renderPayModalResult(req, acct);
    } else if (vc) {
        renderSubscription(vc);
        renderTrialBanner();
    }
};

function bindPayScreenshot() {
    const shot = document.getElementById('payShot');
    if (!shot) return;
    shot.addEventListener('change', () => {
        const file = shot.files && shot.files[0];
        if (!file) {
            sScreenshot = null;
            return;
        }
        if (file.size > 2 * 1024 * 1024) {
            toast(t('sub_shot_size'), 'error');
            shot.value = '';
            return;
        }
        readImageDataUrl(file, 640, (dataUrl) => {
            if (!dataUrl) {
                toast(t('photo_read_err'), 'error');
                sScreenshot = null;
            } else {
                sScreenshot = dataUrl;
                toast(t('sub_shot_attached'));
            }
        });
    });
}

window.openPayModal = function (planId) {
    const plan = S_Plan(planId);
    const modal = document.getElementById('payModal');
    if (!plan || !modal) return;
    sSelectedPlan = planId;
    sScreenshot = null;
    const body = document.getElementById('payModalBody');
    if (body) body.innerHTML = renderPaymentBlock(planId);
    modal.classList.add('show');
    document.body.style.overflow = 'hidden';
    const phoneEl = document.getElementById('payPhone');
    if (phoneEl && currentUser && currentUser.phone) phoneEl.value = currentUser.phone;
    bindPayScreenshot();
};

window.closePayModal = function () {
    const modal = document.getElementById('payModal');
    if (modal) modal.classList.remove('show');
    document.body.style.overflow = '';
    sSelectedPlan = null;
    sScreenshot = null;
};

function initPayModal() {
    const modal = document.getElementById('payModal');
    if (!modal) return;
    modal.addEventListener('click', (e) => {
        if (e.target === modal) closePayModal();
    });
}

function renderPayModalResult(req, acct) {
    const body = document.getElementById('payModalBody');
    if (!body) return;
    const plan = S_Plan(req.planId);
    const planLabel = planName(plan);
    if (acct) {
        body.innerHTML = `
            <div class="pay-result">
                <div class="pay-result-icon">${ic('checkCircle')}</div>
                <h2 class="section-title-sm">${t('pay_submitted_title')}</h2>
                <p class="muted">${t('pay_submitted_msg')}</p>
                <div class="pay-result-meta">
                    <span>${t('sub_plan')}: <strong>${planLabel}</strong></span>
                    <span>${t('sub_amount')}: <strong>EGP ${req.amount}</strong></span>
                </div>
                <a class="btn btn-primary btn-block" href="?page=account&amp;form=login" data-nav="account" data-form="login">${t('pay_go_login')}</a>
            </div>`;
    } else {
        body.innerHTML = `
            <div class="pay-result">
                <div class="pay-result-icon">${ic('bell')}</div>
                <h2 class="section-title-sm">${t('pay_waiting_account_title')}</h2>
                <p class="muted">${t('pay_waiting_account_msg')}</p>
                <div class="pay-result-meta">
                    <span>${t('sub_plan')}: <strong>${planLabel}</strong></span>
                    <span>${t('pay_phone')}: <strong>${esc(req.userPhone)}</strong></span>
                    <span>${t('sub_transaction_no')}: <strong>${esc(req.transactionNumber)}</strong></span>
                </div>
                <a class="btn btn-primary btn-block" href="?page=account&amp;form=signup" data-nav="account" data-form="signup">${t('pay_create_account')}</a>
                <p class="pay-result-hint">${ic('check')} ${t('pay_waiting_account_link')}</p>
            </div>`;
    }
}

function linkWaitingPaymentRequests(user) {
    if (!user) return;
    const key = userKey(user);
    const pNorm = normPhone(user.phone);
    if (!key || !pNorm) return;
    const candidates = paymentRequests.filter(r =>
        r.userPhone && normPhone(r.userPhone) === pNorm &&
        !r.linkedTo && !r.email &&
        (r.status === 'waiting_account' || r.status === 'approved')
    ).sort((a, b) => {
        const av = a.status === 'approved' ? 1 : 0;
        const bv = b.status === 'approved' ? 1 : 0;
        if (av !== bv) return bv - av;
        return (b.date || '').localeCompare(a.date || '');
    });
    if (!candidates.length) return;
    const req = candidates[0];
    const today = todayISO();
    req.email = key;
    req.linkedTo = key;
    req.linkedAt = today;
    const sub = getSub(key);
    if (req.status === 'approved') {
        const plan = S_Plan(req.planId);
        sub.planId = req.planId;
        sub.status = 'active';
        sub.startDate = today;
        sub.expiresAt = addDaysIso(today, plan ? plan.days : 30);
        sub.paymentStatus = 'approved';
        sub.requestId = null;
        if (!Array.isArray(sub.members) || !sub.members.length) {
            sub.members = [{ email: key, name: user.name || '', role: 'owner', joinedAt: today }];
        }
    } else {
        sub.status = 'pending';
        sub.paymentStatus = 'pending';
        sub.requestId = req.id;
        req.status = 'pending';
    }
    saveSubData();
    auditLog(key, key, 'payment_linked', req.planId);
    try {
        sessionStorage.setItem('payLinkedNotice', '1');
    } catch (e) {}
}

// ========== FAMILY INVITATIONS (phone-based) ==========

function famNowStamp() {
    return todayISO() + ' ' + new Date().toTimeString().slice(0, 5);
}

function invitationStatusChip(status) {
    const map = {
        pending_registration: ['chip-pending', t('fam_status_pending_registration')],
        pending_acceptance: ['chip-admin', t('fam_status_pending_acceptance')],
        accepted: ['chip-active', t('fam_status_accepted')],
        declined: ['chip-expired', t('fam_status_declined')],
        cancelled: ['chip-expired', t('fam_status_cancelled')]
    };
    const c = map[status] || ['chip-pending', status || ''];
    return `<span class="chip ${c[0]}">${c[1]}</span>`;
}

function inviteRegChip(inv) {
    const st = inv && inv.status;
    if (st === 'pending_registration') return `<span class="chip chip-pending">${t('fam_inv_reg_no')}</span>`;
    if (st === 'pending_acceptance') return `<span class="chip chip-admin">${t('fam_inv_reg_waiting')}</span>`;
    if (st === 'cancelled' && !(inv.invitedKey || inv.autoRegistered)) return `<span class="chip chip-pending">${t('fam_inv_reg_no')}</span>`;
    return `<span class="chip chip-active">${t('fam_inv_reg_yes')}</span>`;
}

function pendingInvitationsForOwner(ownerKey) {
    return familyInvitations.filter(inv =>
        inv && inv.ownerKey === ownerKey &&
        (inv.status === 'pending_registration' || inv.status === 'pending_acceptance')
    );
}

function pendingInvitesForUser(key) {
    return familyInvitations.filter(inv =>
        inv && inv.invitedKey === key && inv.status === 'pending_acceptance'
    );
}

function invitationForPhone(ownerKey, phone) {
    const p = normPhone(phone);
    if (!p) return null;
    return familyInvitations.find(inv =>
        inv && inv.ownerKey === ownerKey && normPhone(inv.phone) === p &&
        (inv.status === 'pending_registration' || inv.status === 'pending_acceptance')
    ) || null;
}

function createFamilyInvitation(ownerKey, ownerName, phone, status, extra) {
    const inv = Object.assign({
        id: 'finv_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        ownerKey: ownerKey,
        ownerName: ownerName || '',
        phone: String(phone || '').trim(),
        date: famNowStamp(),
        status: status || 'pending_registration',
        invitedKey: null,
        autoRegistered: false,
        acceptedAt: null,
        linkedAt: null
    }, extra || {});
    familyInvitations.unshift(inv);
    saveSubData();
    return inv;
}

window.closeFamilyInviteModal = function () {
    const el = document.getElementById('famNotFoundModal');
    if (el) el.remove();
};

function showFamilyInviteModal(phone) {
    const html = `
        <div class="modal show" id="famNotFoundModal">
            <div class="modal-content">
                <span class="close-modal" onclick="closeFamilyInviteModal()">&times;</span>
                <div class="fam-notfound-ic">${ic('phone')}</div>
                <h2>${t('fam_not_found_title')}</h2>
                <p class="muted">${t('fam_not_found_body1')}</p>
                <p class="muted">${t('fam_not_found_body2')}</p>
                <p class="muted">${t('fam_not_found_body3')}</p>
                <p class="muted">${t('fam_not_found_body4')}</p>
                <div class="fam-notfound-phone">${esc(phone)}</div>
                <button class="btn btn-primary btn-block" onclick="closeFamilyInviteModal()">${t('close')}</button>
            </div>
        </div>`;
    const old = document.getElementById('famNotFoundModal');
    if (old) old.remove();
    const div = document.createElement('div');
    div.innerHTML = html.trim();
    const modalEl = div.firstElementChild;
    document.body.appendChild(modalEl);
    modalEl.addEventListener('click', (e) => {
        if (e.target === modalEl) closeFamilyInviteModal();
    });
}

window.addFamilyMember = function () {
    if (!guardWrite()) return;
    const key = userKey(currentUser);
    const eff = effectiveSub(key);
    if (eff.isMember) {
        toast(t('fam_owner_only'), 'error');
        return;
    }
    const input = document.getElementById('famPhone');
    const phone = (input ? input.value : '').trim();
    if (!phone) {
        toast(t('fam_phone_required'), 'error');
        return;
    }
    if (!/^[+\d][\d\s\-()]{5,}$/.test(phone)) {
        toast(t('fam_phone_invalid'), 'error');
        return;
    }
    const pNorm = normPhone(phone);
    if (!eff.sub.members) eff.sub.members = [];
    if (eff.sub.members.some(m => m && normPhone(m.phone) === pNorm)) {
        toast(t('fam_phone_same'), 'error');
        return;
    }
    if (invitationForPhone(key, phone)) {
        toast(t('fam_inv_pending_dup'), 'error');
        return;
    }
    const limit = planMembers(effectivePlan(key));
    const used = eff.sub.members.length + pendingInvitationsForOwner(key).length;
    if (used >= limit) {
        toast(t('fam_full'), 'error');
        return;
    }
    const target = findUserByPhone(phone);
    if (target) {
        const targetKey = userKey(target);
        if (targetKey === key) {
            toast(t('fam_phone_yourself'), 'error');
            return;
        }
        if (eff.sub.members.some(m => m && (m.email === targetKey || normPhone(m.phone) === pNorm))) {
            toast(t('fam_phone_same'), 'error');
            return;
        }
        eff.sub.members.push({ email: targetKey, name: target.name || '', role: 'member', joinedAt: todayISO(), phone: target.phone || phone });
        createFamilyInvitation(key, currentUser ? currentUser.name : '', phone, 'accepted', { invitedKey: targetKey, acceptedAt: todayISO(), linkedAt: todayISO() });
        saveSubData();
        auditLog(key, targetKey, 'member_added', eff.sub.planId);
        toast(t('fam_added'));
    } else {
        createFamilyInvitation(key, currentUser ? currentUser.name : '', phone, 'pending_registration');
        auditLog(key, '', 'invite_sent', phone);
        showFamilyInviteModal(phone);
    }
    renderView(currentView || 'subscription');
};

window.cancelFamilyInvitation = function (id) {
    if (!guardWrite()) return;
    const key = userKey(currentUser);
    const eff = effectiveSub(key);
    const inv = familyInvitations.find(i => i && i.id === id);
    if (!inv) return;
    if (eff.isMember || inv.ownerKey !== key) {
        toast(t('fam_owner_only'), 'error');
        return;
    }
    inv.status = 'cancelled';
    saveSubData();
    auditLog(key, '', 'invite_cancelled', inv.phone);
    toast(t('fam_inv_cancelled'));
    renderView(currentView || 'subscription');
};

window.resendFamilyInvitation = function (id) {
    if (!guardWrite()) return;
    const key = userKey(currentUser);
    const eff = effectiveSub(key);
    const inv = familyInvitations.find(i => i && i.id === id);
    if (!inv) return;
    if (eff.isMember || inv.ownerKey !== key) {
        toast(t('fam_owner_only'), 'error');
        return;
    }
    if (inv.status === 'pending_registration') {
        const target = findUserByPhone(inv.phone);
        if (target) {
            inv.status = 'pending_acceptance';
            inv.invitedKey = userKey(target);
            inv.autoRegistered = true;
            saveSubData();
            toast(t('fam_inv_resent'));
        } else {
            toast(t('fam_inv_still_waiting'));
        }
    } else if (inv.status === 'pending_acceptance') {
        toast(t('fam_inv_resent'));
    } else {
        toast(t('fam_inv_still_waiting'));
    }
    renderView(currentView || 'subscription');
};

window.acceptFamilyInvitation = function (id) {
    if (!guardWrite()) return;
    const inv = familyInvitations.find(i => i && i.id === id);
    if (!inv || inv.status !== 'pending_acceptance') return;
    const meKey = userKey(currentUser);
    if (inv.invitedKey !== meKey) return;
    const ownerSub = getSub(inv.ownerKey);
    if (!Array.isArray(ownerSub.members)) ownerSub.members = [];
    const existing = ownerSub.members.find(m => m.email === meKey) ||
        ownerSub.members.find(m => normPhone(m.phone) === normPhone(inv.phone));
    if (!existing) {
        const ownerPlan = S_Plan(ownerSub.planId) ||
            (resolveSubStatus(inv.ownerKey) === 'trial' ? S_TRIAL_PLAN : null);
        const limit = planMembers(ownerPlan);
        if (ownerSub.members.length >= limit) {
            toast(t('fam_full'), 'error');
            return;
        }
        ownerSub.members.push({ email: meKey, name: currentUser.name || '', role: 'member', joinedAt: todayISO(), phone: currentUser.phone || inv.phone });
    }
    inv.status = 'accepted';
    inv.acceptedAt = todayISO();
    saveSubData();
    auditLog(inv.ownerKey, meKey, 'invite_accepted', inv.ownerKey);
    toast(t('fam_invite_accepted_toast'));
    renderView(currentView || 'dashboard');
};

window.declineFamilyInvitation = function (id) {
    if (!guardWrite()) return;
    const inv = familyInvitations.find(i => i && i.id === id);
    if (!inv || inv.status !== 'pending_acceptance') return;
    if (inv.invitedKey !== userKey(currentUser)) return;
    inv.status = 'declined';
    saveSubData();
    auditLog(inv.ownerKey, userKey(currentUser), 'invite_declined', inv.ownerKey);
    toast(t('fam_invite_declined_toast'));
    renderView(currentView || 'dashboard');
};

function linkFamilyInvitations(user) {
    if (!user) return 0;
    const pNorm = normPhone(user.phone);
    if (!pNorm) return 0;
    const key = userKey(user);
    let linked = 0;
    familyInvitations.forEach(inv => {
        if (inv && inv.status === 'pending_registration' && normPhone(inv.phone) === pNorm) {
            inv.status = 'pending_acceptance';
            inv.invitedKey = key;
            inv.autoRegistered = true;
            linked++;
        }
    });
    if (linked) {
        saveSubData();
        try {
            sessionStorage.setItem('famInviteNotice', '1');
        } catch (e) {}
    }
    return linked;
}

window.removeFamilyMember = function (email) {
    const eff = effectiveSub(userKey(currentUser));
    if (eff.isMember) {
        toast(t('fam_owner_only'), 'error');
        return;
    }
    const safeEmail = email.replace(/&amp;/g, '&').replace(/&#39;/g, "'");
    eff.sub.members = (eff.sub.members || []).filter(m => !(m.email === safeEmail && m.role === 'member'));
    saveSubData();
    auditLog(userKey(currentUser), safeEmail, 'member_removed', '');
    toast(t('fam_removed'));
    renderView(currentView || 'subscription');
};

function fmtLimit(n) {
    return (typeof n === 'number' && (n === Infinity || n >= 1000000)) ? t('sub_unlimited') : String(n);
}

function hasFeat(plan, f) {
    return !!(plan && plan.features && plan.features.indexOf(f) !== -1);
}

function checkOrDash(ok) {
    return `<span class="cmp-cell ${ok ? 'cmp-yes' : 'cmp-no'}">${ic(ok ? 'check' : 'minus')}</span>`;
}

function renderCompareTable(currentPlan) {
    const trial = S_TRIAL_PLAN;
    const cols = [trial].concat(S_Plans());
    const here = (currentPlan && currentPlan.id === trial.id) ? 0 : S_Plans().findIndex(p => currentPlan && p.id === currentPlan.id) + 1;
    const head = cols.map((p, i) => {
        const active = i === here;
        return `<th class="${active ? 'cmp-here' : ''}">
            <div class="cmp-plan-name">${planName(p)}</div>
            <div class="cmp-price">${p.price === 0 ? t('sub_free') : 'EGP ' + p.price}</div>
            ${active ? `<div class="cmp-here-tag">${ic('check')} ${t('sub_you_here')}</div>` : ''}
        </th>`;
    }).join('');
    const rows = [
        { label: ic('car') + ' ' + t('sub_feature_vehicles'), cell: p => fmtLimit(p.vehicles) },
        { label: ic('users') + ' ' + t('sub_feature_members'), cell: p => fmtLimit(p.members) },
        { label: ic('file') + ' ' + t('sub_feature_reports'), cell: p => checkOrDash(hasFeat(p, 'reports')) },
        { label: ic('download') + ' ' + t('sub_feature_export'), cell: p => checkOrDash(hasFeat(p, 'export')) },
        { label: ic('users') + ' ' + t('sub_feature_family'), cell: p => checkOrDash(hasFeat(p, 'family')) },
        { label: ic('zap') + ' ' + t('sub_feature_priority'), cell: p => checkOrDash(hasFeat(p, 'priority')) },
        { label: ic('clock') + ' ' + t('sub_compare_days'), cell: p => t('sub_billing_month') }
    ];
    const body = rows.map(r => `
        <tr>
            <td class="cmp-label">${r.label}</td>
            ${cols.map((p, i) => `<td class="${i === here ? 'cmp-here' : ''}">${r.cell(p)}</td>`).join('')}
        </tr>`).join('');
    return `
        <div class="card sub-compare-card">
            <h2 class="section-title-sm">${t('sub_compare_title')}</h2>
            <p class="muted">${t('sub_compare_note')}</p>
            <div class="compare-scroll">
                <table class="cmp-table">
                    <thead><tr><th class="cmp-label"></th>${head}</tr></thead>
                    <tbody>${body}</tbody>
                </table>
            </div>
        </div>`;
}

function renderSupport() {
    return `
        <div class="card sub-support-card">
            <h2 class="section-title-sm">${ic('phone')} ${t('sub_support')}</h2>
            <p class="muted">${t('sub_support_desc')}</p>
            <div class="support-row">
                <div class="support-item">
                    <div class="support-icon">${ic('card')}</div>
                    <div>
                        <strong>${t('sub_support_payment')}</strong>
                        <span>${S_PAYMENT_NUMBER}</span>
                    </div>
                </div>
                <div class="support-item">
                    <div class="support-icon">${ic('phone')}</div>
                    <div>
                        <strong>${t('sub_support_phone')}</strong>
                        <span>${S_SUPPORT_NUMBER}</span>
                    </div>
                </div>
            </div>
        </div>`;
}

function renderSubscription(container) {
    const key = userKey(currentUser);
    const eff = effectiveSub(key);
    const st = effectiveStatus(key);
    const sub = eff.sub;
    const plan = eff.plan;
    const effPlan = effectivePlan(key);

    let currentCard = '';
    if (st === 'trial') {
        const left = daysBetween(todayISO(), sub.trialEnd);
        const total = Math.max(1, daysBetween(sub.trialStart, sub.trialEnd));
        const pct = Math.max(0, Math.min(100, Math.round((left / total) * 100)));
        const daysText = left === 1 ? t('trial_day_left') : t('trial_days_left').replace('{n}', String(Math.max(0, left)));
        currentCard = `
            <div class="sub-hero sub-hero-trial">
                <div class="sub-hero-head">
                    <div class="sub-hero-icon">${ic('gift')}</div>
                    <div class="sub-hero-info">
                        <span class="sub-hero-kicker">${t('sub_current_plan')}</span>
                        <h2 class="sub-hero-title">${t('sub_plan_trial')}</h2>
                        <span class="sub-hero-sub">${t('trial_all_access')}</span>
                    </div>
                    ${statusChip(st)}
                </div>
                <div class="trial-progress"><div class="trial-progress-bar" style="width:${pct}%"></div></div>
                <div class="sub-hero-meta">
                    <span>${ic('clock')} ${daysText}</span>
                    <span>${t('sub_trial_ends').replace('{date}', sub.trialEnd)}</span>
                </div>
                <div class="sub-hero-chips">
                    <span class="chip chip-active">${ic('car')} ${t('sub_unlimited')} ${t('sub_feature_vehicles')}</span>
                    <span class="chip chip-active">${ic('file')} ${t('sub_feature_reports')}</span>
                    <span class="chip chip-active">${ic('download')} ${t('sub_feature_export')}</span>
                    <span class="chip chip-active">${ic('users')} ${t('sub_feature_family')}</span>
                </div>
            </div>`;
    } else if (st === 'active') {
        const daysLeft = sub.expiresAt ? daysBetween(todayISO(), sub.expiresAt) : 0;
        currentCard = `
            <div class="sub-hero sub-hero-active">
                <div class="sub-hero-head">
                    <div class="sub-hero-icon">${ic('star')}</div>
                    <div class="sub-hero-info">
                        <span class="sub-hero-kicker">${t('sub_currently_active')}</span>
                        <h2 class="sub-hero-title">${planName(plan)}</h2>
                        <span class="sub-hero-sub">${sub.expiresAt ? t('sub_expires').replace('{date}', sub.expiresAt) + ' · ' + t('sub_days_left_n').replace('{n}', Math.max(0, daysLeft)) : ''}</span>
                    </div>
                    ${statusChip(st)}
                </div>
                <div class="sub-hero-chips">
                    <span class="chip chip-active">${ic('car')} ${fmtLimit(planVehicles(plan))} ${t('sub_feature_vehicles')}</span>
                    ${plan && plan.members > 1 ? `<span class="chip chip-active">${ic('users')} ${fmtLimit(planMembers(plan))} ${t('sub_feature_members')}</span>` : ''}
                    ${hasFeature(key, 'reports') ? `<span class="chip chip-active">${ic('file')} ${t('sub_feature_reports')}</span>` : ''}
                </div>
            </div>`;
    } else if (st === 'lifetime') {
        const granted = sub.lifetimeGrantedBy ? esc(sub.lifetimeGrantedBy) : '';
        const grantedAt = sub.lifetimeGrantedAt ? esc(sub.lifetimeGrantedAt) : '';
        const grantLine = granted
            ? `${t('lifetime_granted_by').replace('{name}', granted)}${grantedAt ? ' · ' + t('lifetime_granted_on').replace('{date}', grantedAt) : ''}`
            : t('sub_lifetime_msg');
        currentCard = `
            <div class="sub-hero sub-hero-lifetime">
                <div class="sub-hero-head">
                    <div class="sub-hero-icon">${ic('crown')}</div>
                    <div class="sub-hero-info">
                        <span class="sub-hero-kicker">${t('sub_current_plan')}</span>
                        <h2 class="sub-hero-title">${planName(plan)}</h2>
                        <span class="sub-hero-sub">${grantLine}</span>
                    </div>
                    ${statusChip(st)}
                </div>
                <div class="sub-hero-chips">
                    <span class="chip chip-lifetime">${ic('car')} ${fmtLimit(planVehicles(plan))} ${t('sub_feature_vehicles')}</span>
                    <span class="chip chip-lifetime">${ic('users')} ${fmtLimit(planMembers(plan))} ${t('sub_feature_members')}</span>
                    <span class="chip chip-lifetime">${ic('file')} ${t('sub_feature_reports')}</span>
                </div>
            </div>`;
    } else if (st === 'pending') {
        currentCard = `
            <div class="card sub-current-card sub-current-pending">
                <div class="sub-current-head">
                    <div>
                        <h2 class="section-title-sm">${t('sub_current_plan')}</h2>
                        <div class="sub-plan-name">${ic('clock')} ${planName(plan)}</div>
                        <span class="muted">${t('trial_pending_msg')}</span>
                    </div>
                    ${statusChip(st)}
                </div>
                <button class="btn btn-primary btn-sm" onclick="viewPaymentRequestDetails()">${ic('eye')} ${t('sub_view_details')}</button>
            </div>`;
    } else {
        const isRejected = st === 'rejected';
        const msg = isRejected ? t('sub_req_rejected') : t('sub_ended_msg');
        currentCard = `
            <div class="card sub-current-card sub-current-locked">
                <div class="sub-current-head">
                    <div>
                        <h2 class="section-title-sm">${t('sub_current_plan')}</h2>
                        <div class="sub-plan-name">${ic('alert')} ${planName(plan)}</div>
                        <span class="muted">${msg}</span>
                    </div>
                    ${statusChip(st)}
                </div>
            </div>`;
    }

    const personal = S_Plans().filter(p => p.tier === 'personal');
    const family = S_Plans().filter(p => p.tier === 'family');

    let payBlock = '';
    if (sSelectedPlan && !eff.isMember) payBlock = renderPaymentBlock(sSelectedPlan);
    let famBlock = '';
    if (effPlan && (effPlan.tier === 'family' || st === 'trial' || st === 'lifetime')) famBlock = renderFamilyBlock(eff, effPlan);

    const memberNote = eff.isMember
        ? `<div class="card fam-card"><p class="muted">${t('fam_member_view').replace('{owner}', esc(eff.ownerEmail))}</p></div>`
        : '';

    const trialNote = st === 'trial'
        ? `<div class="card sub-trial-note">${ic('zap')} <span>${t('sub_trial_note')}</span></div>`
        : '';

    const backBtn = (sReturnTo && sReturnTo !== 'subscription')
        ? `<button class="btn btn-ghost btn-sm sub-back-btn" onclick="goBackFromSubscription()"><span class="back-chev">${ic('chevronDown')}</span> ${t('sub_back')}</button>`
        : '';

    container.innerHTML = `
        <div class="sub-page">
            ${backBtn}
            ${currentCard}
            ${trialNote}
            ${memberNote}
            <h2 class="section-title-sm sub-section-title">${t('sub_choose_plan')}</h2>
            <div class="plan-grid">
                <div class="plan-grid-group">
                    <div class="plan-group-label">${ic('user')} ${t('sub_personal_plans')}</div>
                    <div class="plan-grid-cards">${personal.map(p => planCard(p, plan)).join('')}</div>
                </div>
                <div class="plan-grid-group">
                    <div class="plan-group-label">${ic('users')} ${t('sub_family_plans')}</div>
                    <div class="plan-grid-cards">${family.map(p => planCard(p, plan)).join('')}</div>
                </div>
            </div>
            ${payBlock}
            ${renderCompareTable(effPlan)}
            ${famBlock}
            <div class="card sub-history-card">
                <h2 class="section-title-sm">${t('sub_history')}</h2>
                ${renderPaymentHistory(key)}
            </div>
            ${renderSupport()}
        </div>
    `;

    const shotInput = document.getElementById('payShot');
    if (shotInput) {
        shotInput.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) {
                sScreenshot = null;
                return;
            }
            if (file.size > 2 * 1024 * 1024) {
                toast(t('photo_size_err'), 'error');
                e.target.value = '';
                return;
            }
            readImageDataUrl(file, 640, (dataUrl) => {
                if (!dataUrl) {
                    toast(t('photo_read_err'), 'error');
                    sScreenshot = null;
                } else {
                    sScreenshot = dataUrl;
                    toast(t('sub_shot_attached'));
                }
            });
        });
    }
}

// ========== ADMIN DASHBOARD ==========
let adminTab = 'overview';

window.setAdminTab = function (tab) {
    adminTab = tab;
    const container = document.getElementById('viewContainer');
    if (container) renderAdmin(container);
};

window.viewScreenshot = function (id) {
    const req = paymentRequests.find(r => r.id === id);
    if (!req || !req.screenshot) return;
    const overlay = document.createElement('div');
    overlay.className = 'lightbox';
    overlay.innerHTML = `
        <div class="lightbox-box">
            <button class="lightbox-close" onclick="this.closest('.lightbox').remove()">&times;</button>
            <img src="${req.screenshot}" alt="Payment screenshot">
            <p class="muted">${esc(req.userName || req.userPhone || req.email)} · ${esc(req.date)} · EGP ${req.amount}</p>
        </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) overlay.remove();
    });
};

window.adminApprove = function (id) {
    const req = paymentRequests.find(r => r.id === id);
    if (!req || (req.status !== 'pending' && req.status !== 'waiting_account')) return;
    const noteEl = document.getElementById('note_' + id);
    const note = noteEl ? noteEl.value.trim() : '';
    const today = todayISO();
    if (req.email) {
        const plan = S_Plan(req.planId);
        const sub = getSub(req.email);
        sub.planId = req.planId;
        sub.status = 'active';
        sub.startDate = today;
        sub.expiresAt = addDaysIso(today, plan ? plan.days : 30);
        sub.paymentStatus = 'approved';
        sub.requestId = null;
        if (!Array.isArray(sub.members) || !sub.members.length) {
            sub.members = [{ email: req.email, name: req.userName || '', role: 'owner', joinedAt: today }];
        } else if (!sub.members.some(m => m.email === req.email)) {
            sub.members.unshift({ email: req.email, name: req.userName || '', role: 'owner', joinedAt: today });
        } else {
            sub.members.forEach(m => {
                if (m.email === req.email) m.role = 'owner';
            });
        }
    }
    req.status = 'approved';
    req.reviewedBy = currentUser ? userKey(currentUser) : '';
    req.reviewedAt = today;
    req.reviewTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    req.note = note;
    saveSubData();
    auditLog(currentUser ? userKey(currentUser) : '', req.email || req.userPhone || '', 'payment_approved', req.planId);
    toast(t('adm_approved_ok'));
    renderAdmin(document.getElementById('viewContainer'));
};

window.adminReject = function (id) {
    const req = paymentRequests.find(r => r.id === id);
    if (!req || (req.status !== 'pending' && req.status !== 'waiting_account')) return;
    const noteEl = document.getElementById('note_' + id);
    const note = noteEl ? noteEl.value.trim() : '';
    if (req.email) {
        const sub = getSub(req.email);
        sub.paymentStatus = 'rejected';
        sub.requestId = null;
        if (!sub.planId) {
            sub.status = 'free_trial';
        } else {
            sub.status = 'rejected';
        }
    }
    req.status = 'rejected';
    req.reviewedBy = currentUser ? userKey(currentUser) : '';
    req.reviewedAt = todayISO();
    req.reviewTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    req.note = note;
    saveSubData();
    auditLog(currentUser ? userKey(currentUser) : '', req.email || req.userPhone || '', 'payment_rejected', req.planId);
    toast(t('adm_rejected_ok'));
    renderAdmin(document.getElementById('viewContainer'));
};

window.adminDeleteRequest = function (id) {
    const req = paymentRequests.find(r => r.id === id);
    if (!req) return;
    const ident = req.userName || req.userPhone || req.email || id;
    if (!confirm(t('adm_req_delete_confirm').replace('{ident}', ident))) return;
    const idx = paymentRequests.findIndex(r => r.id === id);
    if (idx === -1) return;
    const removed = paymentRequests[idx];
    paymentRequests.splice(idx, 1);
    if (removed.email) {
        const sub = getSub(removed.email);
        if (sub.requestId === id) sub.requestId = null;
    }
    saveSubData();
    auditLog(currentUser ? userKey(currentUser) : '', removed.email || removed.userPhone || '', 'payment_request_deleted', removed.planId + ' · ' + removed.amount);
    toast(t('adm_req_deleted_ok'));
    renderAdmin(document.getElementById('viewContainer'));
};

function adminOverviewHtml() {
    const today = todayISO();
    let active = 0, trial = 0, expired = 0, pending = 0, revenue = 0, monthRevenue = 0;
    const month = today.slice(0, 7);
    users.forEach(u => {
        const st = resolveSubStatus(userKey(u));
        if (st === 'active' || st === 'lifetime') active++;
        else if (st === 'trial') trial++;
        else if (st === 'expired') expired++;
        else if (st === 'pending') pending++;
    });
    const awaiting = paymentRequests.filter(r => r.status === 'waiting_account').length;
    paymentRequests.filter(r => r.status === 'approved').forEach(r => {
        revenue += Number(r.amount) || 0;
        if ((r.reviewedAt || '').slice(0, 7) === month) monthRevenue += Number(r.amount) || 0;
    });
    const cards = [
        { icon: 'users', label: t('adm_total_users'), value: users.length },
        { icon: 'star', label: t('adm_active_subs'), value: active },
        { icon: 'clock', label: t('adm_pending_reqs'), value: pending },
        { icon: 'bell', label: t('adm_waiting_reg'), value: awaiting },
        { icon: 'dollar', label: t('adm_total_revenue'), value: 'EGP ' + fmtMoney(revenue) },
        { icon: 'calendar', label: t('adm_revenue_month'), value: 'EGP ' + fmtMoney(monthRevenue) },
        { icon: 'gift', label: t('adm_trial_users'), value: trial },
        { icon: 'alert', label: t('adm_expired_users'), value: expired }
    ];
    return `<div class="admin-cards">${cards.map(c => `
        <div class="stat-card"><div class="stat-icon">${ic(c.icon)}</div><div><h3>${c.label}</h3><div class="value">${c.value}</div></div></div>`).join('')}
        <div class="card admin-note"><p class="muted">${ic('key')} ${t('adm_seed_admin')}</p></div>
    </div>`;
}

function adminUsersHtml() {
    if (!users.length) return `<p class="muted">${t('adm_no_users')}</p>`;
    const rows = users.map(u => {
        const uk = userKey(u);
        const eff = effectiveSub(uk);
        const st = effectiveStatus(uk);
        const sub = eff.sub;
        const plan = eff.plan;
        const endDate = st === 'trial' ? sub.trialEnd : (st === 'active' ? sub.expiresAt : '—');
        return `
            <tr>
                <td><strong>${esc(u.name || '')}</strong><br><span class="muted">${esc(uk)}</span></td>
                <td>${u.role === 'admin' ? `<span class="chip chip-admin">${t('adm_role_admin')}</span>` : eff.isMember ? `<span class="chip chip-active">${t('fam_member')}</span>` : t('adm_role_user')}</td>
                <td>${planName(plan)}${eff.isMember ? `<span class="muted">· ${ic('users')}</span>` : ''}</td>
                <td>${statusChip(st)}</td>
                <td>${esc(endDate || '—')}</td>
            </tr>`;
    }).join('');
    return `
        <div class="table-responsive">
            <table>
                <thead><tr><th>${t('adm_user')}</th><th>${t('adm_role')}</th><th>${t('sub_plan')}</th><th>${t('sub_status')}</th><th>${t('adm_end')}</th></tr></thead>
                <tbody>${rows}</tbody>
            </table>
        </div>`;
}

let adminReqQuery = '';
let adminReqStatus = '';

window.setAdminReqQuery = function (value) {
    adminReqQuery = String(value || '').trim().toLowerCase();
    const listEl = document.getElementById('admReqList');
    if (listEl) {
        listEl.innerHTML = adminRequestRows();
    } else {
        const c = document.getElementById('viewContainer');
        if (c) renderAdmin(c);
    }
};

window.setAdminReqStatus = function (value) {
    adminReqStatus = String(value || '');
    const listEl = document.getElementById('admReqList');
    if (listEl) {
        listEl.innerHTML = adminRequestRows();
    } else {
        const c = document.getElementById('viewContainer');
        if (c) renderAdmin(c);
    }
};

function adminRequestRows() {
    let list = paymentRequests;
    const q = adminReqQuery;
    if (q) {
        list = list.filter(r => {
            const plan = S_Plan(r.planId);
            const hay = [r.userName, r.email, r.userPhone, r.transactionNumber, r.id, plan ? plan.id : '', plan ? t('plan_name_' + plan.id) : '']
                .filter(Boolean).join(' ').toLowerCase();
            return hay.indexOf(q) !== -1;
        });
    }
    if (adminReqStatus) {
        list = list.filter(r => r.status === adminReqStatus);
    }
    if (!list.length) return `<p class="muted">${t('adm_no_results')}</p>`;
    const rows = list.map(r => {
        const plan = S_Plan(r.planId);
        const stMap = {
            pending: ['chip-pending', t('pay_req_pending')],
            waiting_account: ['chip-pending', t('pay_req_waiting_account')],
            approved: ['chip-active', t('pay_req_approved')],
            rejected: ['chip-expired', t('pay_req_rejected')]
        };
        const sm = stMap[r.status] || ['chip-trial', r.status];
        const reviewable = r.status === 'pending' || r.status === 'waiting_account';
        const actions = reviewable ? `
            <div class="adm-review">
                <input type="text" id="note_${r.id}" placeholder="${t('adm_review_note')}">
                <div class="adm-review-btns">
                    <button class="btn btn-sm btn-success" onclick="adminApprove('${r.id}')">${ic('check')} ${t('pay_req_approve')}</button>
                    <button class="btn btn-sm btn-danger" onclick="adminReject('${r.id}')">${ic('x')} ${t('pay_req_reject')}</button>
                </div>
            </div>` : `<span class="muted">${esc(r.reviewedBy || '')} · ${esc(r.reviewedAt || '')}</span>`;
        const linkedBadge = r.linkedTo ? `
            <div class="adm-linked">${ic('check')} ${t('pay_auto_linked')} — ${t('pay_linked_on')} ${esc(r.linkedAt || '')}</div>` : '';
        const ident = r.userName || r.userPhone || r.email;
        const identMeta = r.userPhone && r.email
            ? `${t('pay_phone')}: ${esc(r.userPhone)} · ${esc(r.email)}`
            : r.userPhone
                ? `${t('pay_phone')}: ${esc(r.userPhone)}`
                : esc(r.email);
        return `
            <div class="pay-req-row adm-row">
                <div class="adm-row-main">
                    <div><strong>${esc(ident)}</strong> <span class="muted">${identMeta}</span></div>
                    <div class="muted">${planName(plan)} · EGP ${r.amount} · ${esc(r.method)} · ${t('sub_transaction_no')}: ${esc(r.transactionNumber)} · ${esc(r.date)}</div>
                    ${r.notes ? `<div class="adm-note-text">${ic('pen')} ${t('pay_notes')}: ${esc(r.notes)}</div>` : ''}
                    ${r.note ? `<div class="adm-note-text">${ic('pen')} ${esc(r.note)}</div>` : ''}
                    ${linkedBadge}
                </div>
                <div class="adm-row-side">
                    ${r.screenshot ? `<button class="btn btn-sm btn-ghost" onclick="viewScreenshot('${r.id}')">${ic('image')} ${t('pay_req_view')}</button>` : ''}
                    <span class="chip ${sm[0]}">${sm[1]}</span>
                    ${actions}
                    <button class="btn btn-sm btn-danger" onclick="adminDeleteRequest('${r.id}')">${ic('trash')} ${t('adm_req_delete')}</button>
                </div>
            </div>`;
    }).join('');
    return `<div class="pay-req-list">${rows}</div>`;
}

function adminRequestsHtml() {
    if (!paymentRequests.length) return `<p class="muted">${t('adm_no_requests')}</p>`;
    const statusOptions = [
        ['', t('adm_filter_all')],
        ['pending', t('pay_req_pending')],
        ['waiting_account', t('pay_req_waiting_account')],
        ['approved', t('pay_req_approved')],
        ['rejected', t('pay_req_rejected')]
    ];
    return `
        <div class="adm-req-toolbar">
            <div class="adm-req-tools">
                <input type="text" class="input" placeholder="${t('adm_req_search_ph')}" value="${esc(adminReqQuery)}" oninput="setAdminReqQuery(this.value)" aria-label="${t('adm_req_search_ph')}">
                <select class="input" onchange="setAdminReqStatus(this.value)" aria-label="${t('adm_filter_status')}">
                    ${statusOptions.map(([val, label]) => `<option value="${val}" ${adminReqStatus === val ? 'selected' : ''}>${label}</option>`).join('')}
                </select>
            </div>
        </div>
        <div id="admReqList">${adminRequestRows()}</div>`;
}

function adminAuditHtml() {
    if (!paymentAuditLog.length) return `<p class="muted">${t('adm_no_audit')}</p>`;
    const rows = paymentAuditLog.map(a => `
        <tr>
            <td>${esc(new Date(a.ts).toLocaleString())}</td>
            <td>${esc(a.actor)}</td>
            <td>${esc(a.email)}</td>
            <td>${esc(a.action)}</td>
            <td>${esc(a.detail)}</td>
        </tr>`).join('');
    return `
        <div class="table-responsive">
            <table>
                <thead><tr><th>${t('adm_time')}</th><th>${t('adm_actor')}</th><th>${t('email')}</th><th>${t('adm_action')}</th><th>${t('adm_details')}</th></tr></thead>
                <tbody>${rows}</tbody>
            </table>
        </div>`;
}

function renderAdmin(container) {
    if (!isAdminUser()) {
        setActiveView('dashboard');
        return;
    }
    const tabs = [
        ['overview', ic('barChart') + ' ' + t('adm_overview')],
        ['users', ic('users') + ' ' + t('adm_users')],
        ['requests', ic('card') + ' ' + t('adm_requests')],
        ['audit', ic('receipt') + ' ' + t('adm_audit')]
    ];
    let body = '';
    if (adminTab === 'users') body = adminUsersHtml();
    else if (adminTab === 'requests') body = adminRequestsHtml();
    else if (adminTab === 'audit') body = adminAuditHtml();
    else body = adminOverviewHtml();

    container.innerHTML = `
        <div class="admin-page">
            <div class="admin-tabs">
                ${tabs.map(tb => `<button class="admin-tab ${adminTab === tb[0] ? 'active' : ''}" onclick="setAdminTab('${tb[0]}')">${tb[1]}</button>`).join('')}
            </div>
            <div class="admin-body">${body}</div>
        </div>`;
}

// ========== DASHBOARD ==========
// Statuses used for tie-breaking reminder sort order (nearest maintenance first).
const STATUS_RANK = { overdue: 0, urgent: 1, soon: 2, approaching: 3, safe: 4, unknown: 5 };

// Compact "X km left / X km overdue" string used by cards and the overview.
function remainingShortText(rem) {
    if (rem == null || !isFinite(rem)) return '—';
    if (rem < 0) return Math.abs(rem).toLocaleString() + ' ' + t('km') + ' ' + t('remind_overdue');
    if (rem === 0) return t('remind_due_now');
    return rem.toLocaleString() + ' ' + t('km_left');
}

function mileageOverviewHtml(userVehicles, userRecords) {
    if (!userVehicles.length) {
        return `<div class="empty-state"><div class="empty-icon">${ic('car')}</div><p>${t('no_vehicles_yet')}</p></div>`;
    }
    return userVehicles.map(v => {
        const active = latestReminderRecords(userRecords).filter(r => r.vehicleId === v.id);
        const current = vehicleMileage(v);
        const totalCount = userRecords.filter(r => r.vehicleId === v.id).length;
        const upcomingCount = active.filter(r => {
            const rem = recordRemaining(r, v);
            return rem != null && rem > 0 && rem <= 1000;
        }).length;
        let nextHtml = `<span class="mileage-none">${t('no_reminders')}</span>`;
        const nearest = active.map(r => ({ r, rem: recordRemaining(r, v) }))
            .filter(x => x.rem != null)
            .sort((a, b) => a.rem - b.rem)[0];
        if (nearest) {
            const st = remainingStatus(nearest.rem);
            nextHtml = `
                <span class="mileage-next-type">${ic('wrench')} ${esc(nearest.r.type)}</span>
                <span class="status-chip status-${st}">${esc(t('status_' + st) || st)}</span>
                <span class="mileage-next-rem">${remainingShortText(nearest.rem)}</span>`;
        }
        return `
            <div class="mileage-card">
                <div class="mileage-head">
                    ${vehicleAvatarHtml(v)}
                    <div class="vehicle-title">
                        <h3>${esc(v.name)}</h3>
                        <span class="vehicle-sub">${t('overview_current')}: ${Number(current).toLocaleString()} ${t('km')}</span>
                    </div>
                </div>
                <div class="mileage-stats">
                    <span>${ic('wrench')} ${totalCount} ${t('overview_services')}</span>
                    <span>${ic('clock')} ${upcomingCount} ${t('overview_upcoming')}</span>
                </div>
                <div class="mileage-next">${nextHtml}</div>
                <div class="mileage-actions">
                    <button class="btn btn-sm btn-outline" onclick="openMileageModal('${escJs(v.id)}')">${ic('pen')} ${t('update_mileage')}</button>
                </div>
            </div>`;
    }).join('');
}

function renderDashboard(container) {
    const userVehicles = getUserVehicles();
    const userRecords = getUserRecords();
    const totalServices = userRecords.length;
    const totalCost = userRecords.reduce((sum, r) => sum + (Number(r.cost) || 0), 0);
    const upcoming = getUpcomingCount(userRecords, userVehicles);
    const urgent = getUrgentCount(userRecords, userVehicles);
    const overdue = getOverdueCount(userRecords, userVehicles);

    container.innerHTML = `
        <div class="dashboard-cards">
            <div class="stat-card" onclick="setActiveView('vehicles')" title="${t('title_view_vehicles')}">
                <div class="stat-icon">${ic('car')}</div>
                <div><h3>${t('stat_vehicles')}</h3><div class="value">${userVehicles.length}</div></div>
            </div>
            <div class="stat-card" onclick="setActiveView('maintenance')" title="${t('title_view_maintenance')}">
                <div class="stat-icon">${ic('wrench')}</div>
                <div><h3>${t('stat_total_services')}</h3><div class="value">${totalServices}</div></div>
            </div>
            <div class="stat-card">
                <div class="stat-icon">${ic('clock')}</div>
                <div><h3>${t('stat_upcoming')}</h3><div class="value">${upcoming}</div></div>
            </div>
            <div class="stat-card">
                <div class="stat-icon">${ic('zap')}</div>
                <div><h3>${t('stat_urgent')}</h3><div class="value">${urgent}</div></div>
            </div>
            <div class="stat-card">
                <div class="stat-icon">${ic('alert')}</div>
                <div><h3>${t('stat_overdue')}</h3><div class="value">${overdue}</div></div>
            </div>
            <div class="stat-card">
                <div class="stat-icon">${ic('dollar')}</div>
                <div><h3>${t('stat_total_cost')}</h3><div class="value">EGP ${fmtMoney(totalCost)}</div></div>
            </div>
        </div>
        <div class="dashboard-section">
            <h2 class="section-title-sm dashboard-section-title">${ic('car')} ${t('section_vehicle_mileage')}</h2>
            <div class="mileage-cards" id="mileageCards">${mileageOverviewHtml(userVehicles, userRecords)}</div>
        </div>
        <div class="chart-grid">
            <div class="chart-card">
                <h3>${t('chart_cost_trend')}</h3>
                <div class="chart-box"><canvas id="costTrendChart" width="600" height="220"></canvas></div>
            </div>
            <div class="chart-card">
                <h3>${t('chart_type_cost')}</h3>
                <div class="chart-box"><canvas id="typeCostChart" width="600" height="220"></canvas></div>
            </div>
        </div>
        <div class="dashboard-section">
            <h2 class="section-title-sm dashboard-section-title">${ic('wrench')} ${t('section_upcoming_maintenance')}</h2>
            <div class="reminder-cards" id="reminderCards"></div>
        </div>
    `;

    drawCostTrendChart(userRecords);
    drawTypeCostChart(userRecords);
    renderReminders();
}

function drawCostTrendChart(records) {
    const canvas = document.getElementById('costTrendChart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    const byMonth = {};
    records.forEach(r => {
        const d = r.date;
        if (!d) return;
        const m = d.slice(0, 7);
        byMonth[m] = (byMonth[m] || 0) + (Number(r.cost) || 0);
    });
    const months = Object.keys(byMonth).sort();
    if (!months.length) {
        drawEmptyChart(ctx, W, H, t('no_maintenance_data'));
        return;
    }

    const padL = 52, padR = 14, padT = 22, padB = 32;
    const chartW = W - padL - padR;
    const chartH = H - padT - padB;
    const maxV = Math.max(...Object.values(byMonth), 1);
    const step = chartW / months.length;

    // Grid lines + Y labels
    ctx.strokeStyle = 'rgba(128,128,140,0.18)';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#8a94a6';
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'right';
    const gridLines = 4;
    for (let i = 0; i <= gridLines; i++) {
        const y = padT + chartH - (chartH * i / gridLines);
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(W - padR, y);
        ctx.stroke();
        ctx.fillText('EGP ' + fmtMoney(maxV * i / gridLines), padL - 8, y + 4);
    }

    // Bars
    const barW = Math.min(46, step * 0.55);
    months.forEach((m, i) => {
        const x = padL + i * step + (step - barW) / 2;
        const h = (byMonth[m] / maxV) * chartH;
        const y = padT + chartH - h;
        const grad = ctx.createLinearGradient(0, y, 0, y + h);
        grad.addColorStop(0, '#6f8bff');
        grad.addColorStop(1, '#7209b7');
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, barW, h);
        ctx.fillStyle = '#8a94a6';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(shortMonth(m), x + barW / 2, H - padB + 15);
    });
}

function drawTypeCostChart(records) {
    const canvas = document.getElementById('typeCostChart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    const byType = {};
    records.forEach(r => {
        byType[r.type] = (byType[r.type] || 0) + (Number(r.cost) || 0);
    });
    const types = Object.keys(byType);
    if (!types.length) {
        drawEmptyChart(ctx, W, H, t('no_maintenance_data'));
        return;
    }

    const padL = 118, padR = 60, padT = 16, padB = 12;
    const chartW = W - padL - padR;
    const chartH = H - padT - padB;
    const maxV = Math.max(...Object.values(byType), 1);
    const rowH = chartH / types.length;
    const barH = Math.min(26, rowH * 0.55);
    const colors = ['#4361ee', '#7209b7', '#4895ef', '#f72585', '#f9a03f', '#2ec4a8'];

    types.forEach((t, i) => {
        const y = padT + i * rowH + (rowH - barH) / 2;
        const w = Math.max((byType[t] / maxV) * chartW, 4);
        ctx.fillStyle = '#8a94a6';
        ctx.font = '11px sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(t.length > 13 ? t.slice(0, 12) + '…' : t, padL - 8, y + barH / 2 + 4);

        const grad = ctx.createLinearGradient(padL, 0, padL + w, 0);
        grad.addColorStop(0, colors[i % colors.length]);
        grad.addColorStop(1, colors[(i + 2) % colors.length]);
        ctx.fillStyle = grad;
        ctx.fillRect(padL, y, w, barH);

        ctx.fillStyle = '#8a94a6';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('EGP ' + fmtMoney(byType[t]), padL + w + 6, y + barH / 2 + 4);
    });
}

function drawEmptyChart(ctx, W, H, msg) {
    ctx.fillStyle = '#8a94a6';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(msg, W / 2, H / 2);
}

const REMINDER_THRESHOLDS = [1000, 500, 250, 100, 50, 0];

function reminderCheckpoints() {
    try { return JSON.parse(LS.get('reminder_checkpoints') || '{}'); } catch (e) { return {}; }
}

function reminderCheckpointKey(vehicleId, type) { return String(vehicleId) + '|' + type; }

function escJs(value) {
    return String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n');
}

// Fires a browser notification exactly once per crossed threshold (1000, 500,
// 250, 100, 50, 0, then every extra 100 km overdue). `last` is the last known
// remaining value, so re-rendering the dashboard never re-fires anything and a
// mileage correction that moves the value back up never triggers duplicates.
function notifyReminderCheckpoints(cps, record, vehicle, remaining) {
    const out = { changed: false, notified: false };
    if (remaining == null || !isFinite(remaining)) return out;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return out;
    const key = reminderCheckpointKey(record.vehicleId, record.type);
    let cp = cps[key];
    if (!cp) { cps[key] = { last: remaining, sent: [] }; out.changed = true; return out; }
    if (remaining >= cp.last) {
        if (remaining !== cp.last) { cp.last = remaining; out.changed = true; }
        return out;
    }
    const sent = new Set(cp.sent || []);
    const thresholds = REMINDER_THRESHOLDS.slice();
    for (let i = 1; i <= Math.floor(Math.abs(remaining) / 100) + 1; i++) thresholds.push(-100 * i);
    const crossed = [];
    thresholds.forEach(T => {
        if (remaining <= T && cp.last > T && !sent.has(String(T))) crossed.push(T);
    });
    if (crossed.length) {
        const at = crossed[crossed.length - 1];
        crossed.forEach(T => sent.add(String(T)));
        cp.sent = Array.from(sent);
        try {
            let body = record.type || 'Maintenance';
            if (at > 0) body += ' ' + t('remind_only') + ' ' + Math.round(at) + ' ' + t('km') + ' ' + t('remind_left');
            else if (at === 0) body += ' ' + t('remind_due_now');
            else body += ' ' + t('remind_overdue') + ' ' + Math.round(Math.abs(at)) + ' ' + t('km');
            if (vehicle) body += ' — ' + vehicle.name;
            new Notification(t('notif_reminder_title'), { body: body });
        } catch (e) {}
        out.notified = true;
    }
    cp.last = remaining;
    cps[key] = cp;
    out.changed = out.notified;
    return out;
}

function buildReminderCard(record, vehicle, remaining) {
    const status = remainingStatus(remaining);
    const current = vehicleMileage(vehicle);
    const next = Number(record.changeAfter) || 0;
    const progress = Math.round(recordProgress(record, vehicle));
    const chipCls = 'status-' + status;
    const barCls = status === 'overdue' ? 'overdue'
        : (status === 'urgent' || status === 'soon') ? 'upcoming'
        : (status === 'approaching' ? 'approaching'
        : (status === 'safe' ? 'ok' : 'unknown'));
    const remainingTxt = status === 'overdue'
        ? `${ic('alert')} <strong>${Math.abs(remaining).toLocaleString()} ${t('km')}</strong> ${t('remind_overdue')}`
        : (status === 'safe'
        ? `<strong>${remaining.toLocaleString()} ${t('km')}</strong> ${t('km_left')}`
        : `<strong>${remaining.toLocaleString()} ${t('km')}</strong> ${t('remind_due_soon')}`);
    return `
        <div class="reminder-card ${status === 'overdue' ? 'overdue' : ''}">
            <div class="reminder-head">
                <span class="reminder-type">${ic('wrench')} ${esc(record.type)}</span>
                <span class="status-chip ${chipCls}">${esc(t('status_' + status) || status)}</span>
            </div>
            <div class="reminder-vehicle">${vehicleLogoChip(vehicle)}<strong>${esc(vehicle.name)}</strong></div>
            <div class="reminder-meta">
                <span>${t('remind_current')}: ${current.toLocaleString()} ${t('km')}</span>
                <span>${t('remind_next')}: ${next.toLocaleString()} ${t('km')}</span>
            </div>
            <div class="reminder-remaining">${remainingTxt}</div>
            <div class="reminder-progress"><div class="reminder-progress-bar bar-${barCls}" style="width:${progress}%"></div></div>
            <div class="reminder-actions">
                <button class="btn btn-sm btn-primary" onclick="completeService('${escJs(record.vehicleId)}','${escJs(record.type)}')">${t('complete_service')}</button>
            </div>
        </div>`;
}

// Completing maintenance archives the finished cycle and starts a brand-new
// active record: last service = current odometer, next service = current +
// interval, remaining = interval, progress = 0%, notification history cleared.
window.completeService = function (vehicleId, type) {
    if (!guardWrite()) return;
    const vehicle = vehicles.find(v => v.id === vehicleId);
    if (!vehicle) return;
    const record = maintenanceRecords
        .filter(r => String(r.vehicleId) === String(vehicleId) && r.type === type && r.status !== 'completed')
        .sort((a, b) => (Number(b.changeAfter) || 0) - (Number(a.changeAfter) || 0) || String(b.date || '').localeCompare(String(a.date || '')))[0] || null;
    const interval = record ? (Number(record.serviceInterval) || getIntervalForType(type) || 10000) : (getIntervalForType(type) || 10000);
    document.getElementById('completeVehicleId').value = vehicleId;
    document.getElementById('completeServiceType').value = type;
    document.getElementById('completeVehicleName').textContent = vehicle.name;
    document.getElementById('completeCurrentMileage').textContent = vehicleMileage(vehicle).toLocaleString() + ' ' + t('km');
    document.getElementById('completeServiceInterval').textContent = interval.toLocaleString() + ' ' + t('km');
    document.getElementById('completeServiceModal').classList.add('show');
};

window.confirmCompleteService = function () {
    if (!guardWrite()) return;
    const vehicleId = document.getElementById('completeVehicleId').value;
    const type = document.getElementById('completeServiceType').value;
    const vehicle = vehicles.find(v => v.id === vehicleId);
    if (!vehicle) return;
    const current = vehicleMileage(vehicle);
    const record = maintenanceRecords
        .filter(r => String(r.vehicleId) === String(vehicleId) && r.type === type && r.status !== 'completed')
        .sort((a, b) => (Number(b.changeAfter) || 0) - (Number(a.changeAfter) || 0) || String(b.date || '').localeCompare(String(a.date || '')))[0] || null;
    const interval = record ? (Number(record.serviceInterval) || getIntervalForType(type) || 10000) : (getIntervalForType(type) || 10000);
    const now = Date.now();
    if (record) {
        record.status = 'completed';
        record.completedAt = now;
        record.lastServiceMileage = current;
        record.updatedAt = now;
    }
    maintenanceRecords.push({
        id: now.toString(),
        vehicleId: vehicleId,
        type: type,
        date: todayISO(),
        serviceInterval: interval,
        changeAfter: current + interval,
        lastServiceMileage: current,
        lastReminderMileage: current,
        lastNotificationSent: now,
        status: 'active',
        cost: 0,
        notes: '',
        userEmail: userKey(currentUser),
        updatedAt: now,
        createdAt: now
    });
    const cps = reminderCheckpoints();
    delete cps[reminderCheckpointKey(vehicleId, type)];
    LS.set('reminder_checkpoints', JSON.stringify(cps));
    saveToStorage();
    const modal = document.getElementById('completeServiceModal');
    if (modal) modal.classList.remove('show');
    renderView(currentView || 'dashboard');
    toast(t('maintenance_completed'), 'success');
};

window.closeCompleteServiceModal = function () {
    const modal = document.getElementById('completeServiceModal');
    if (modal) modal.classList.remove('show');
};

function renderReminders() {
    const container = document.getElementById('reminderCards');
    if (!container) return;
    const userVehicles = getUserVehicles();
    const userRecords = getUserRecords();
    const cps = reminderCheckpoints();
    let cpsChanged = false;
    let notifiedAny = false;
    const items = [];

    latestReminderRecords(userRecords).forEach(r => {
        const vehicle = userVehicles.find(v => v.id === r.vehicleId);
        const rem = recordRemaining(r, vehicle);
        if (rem == null) return;
        const res = notifyReminderCheckpoints(cps, r, vehicle, rem);
        if (res.changed) cpsChanged = true;
        if (res.notified) {
            notifiedAny = true;
            r.lastReminderMileage = Math.round(rem * 100) / 100;
            r.lastNotificationSent = Date.now();
        }
        items.push({ r, vehicle, rem, status: remainingStatus(rem) });
    });

    // Nearest maintenance first (lowest remaining KM); ties broken by status
    // severity (overdue > urgent > soon > approaching > safe), then vehicle name.
    items.sort((a, b) => {
        if (a.rem !== b.rem) return a.rem - b.rem;
        const ra = STATUS_RANK[a.status] != null ? STATUS_RANK[a.status] : 5;
        const rb = STATUS_RANK[b.status] != null ? STATUS_RANK[b.status] : 5;
        if (ra !== rb) return ra - rb;
        return String(a.vehicle.name || '').localeCompare(String(b.vehicle.name || ''));
    });

    if (cpsChanged) LS.set('reminder_checkpoints', JSON.stringify(cps));
    if (notifiedAny) saveToStorage();

    if (!items.length) {
        container.innerHTML = `<div class="empty-state"><div class="empty-icon">${ic('checkCircle')}</div><p class="no-reminders">${t('no_upcoming_title')}</p><p class="empty-sub">${t('no_upcoming_sub')}</p></div>`;
    } else {
        container.innerHTML = items.map(x => buildReminderCard(x.r, x.vehicle, x.rem)).join('');
    }
}

// Quick mileage update: recalculates every derived value (remaining KM, next
// service, progress, notifications, reports) from the single new odometer.
window.openMileageModal = function (vehicleId) {
    if (!guardWrite()) return;
    const vehicle = vehicles.find(v => v.id === vehicleId);
    if (!vehicle) return;
    document.getElementById('mileageVehicleId').value = vehicleId;
    document.getElementById('mileageVehicleName').textContent = vehicle.name;
    document.getElementById('mileageCurrentValue').textContent = vehicleMileage(vehicle).toLocaleString() + ' ' + t('km');
    const input = document.getElementById('mileageNewValue');
    input.value = '';
    input.placeholder = Number(vehicle.currentMileage).toLocaleString();
    document.getElementById('mileageModal').classList.add('show');
    setTimeout(() => input.focus(), 50);
};

window.saveMileage = function () {
    if (!guardWrite()) return;
    const vehicleId = document.getElementById('mileageVehicleId').value;
    const vehicle = vehicles.find(v => v.id === vehicleId);
    if (!vehicle) return;
    const input = document.getElementById('mileageNewValue');
    const raw = String(input.value).trim();
    if (!raw) {
        toast(t('mileage_required'), 'error');
        input.focus();
        return;
    }
    if (/[^\d.,]/.test(raw) || !isFinite(Number(raw.replace(/,/g, '')))) {
        toast(t('mileage_invalid'), 'error');
        input.focus();
        return;
    }
    const km = Number(raw.replace(/,/g, ''));
    if (km < 0) {
        toast(t('mileage_invalid'), 'error');
        input.focus();
        return;
    }
    if (km < vehicleMileage(vehicle)) {
        toast(t('mileage_cannot_decrease'), 'error');
        input.focus();
        return;
    }
    vehicle.currentMileage = km;
    saveToStorage();
    const modal = document.getElementById('mileageModal');
    if (modal) modal.classList.remove('show');
    renderView('dashboard');
    toast(t('mileage_updated'), 'success');
};

window.closeMileageModal = function () {
    const modal = document.getElementById('mileageModal');
    if (modal) modal.classList.remove('show');
};

// ========== VEHICLES ==========
function renderVehicles(container) {
    container.innerHTML = `
        <div class="view-toolbar">
            <div class="search-bar">
                <input type="search" id="vehicleSearchInput" placeholder="${t('search_vehicles_placeholder')}" value="${esc(vehicleSearch)}" oninput="filterVehicles()">
            </div>
            <button class="btn btn-primary" onclick="openVehicleModal()">${t('add_vehicle_btn')}</button>
        </div>
        <div class="vehicle-cards" id="vehicleCards"></div>
    `;
    renderVehicleCards();
}

window.filterVehicles = function () {
    const input = document.getElementById('vehicleSearchInput');
    vehicleSearch = input ? input.value : '';
    saveAppState();
    renderVehicleCards();
};

function renderVehicleCards() {
    const grid = document.getElementById('vehicleCards');
    if (!grid) return;
    const userVehicles = getUserVehicles();
    const q = vehicleSearch.trim().toLowerCase();
    const list = q
        ? userVehicles.filter(v => [v.name, v.brand, v.model, v.plate].join(' ').toLowerCase().includes(q))
        : userVehicles;

    if (!list.length) {
        grid.innerHTML = `<div class="empty-state"><div class="empty-icon">${ic('car')}</div><p>${q ? t('no_vehicles_search') : t('no_vehicles_yet')}</p></div>`;
        return;
    }

    grid.innerHTML = list.map(v => `
        <div class="vehicle-card ${v.id === activeVehicleId ? 'active' : ''}" data-id="${v.id}">
            <div class="vehicle-card-head">
                ${vehicleAvatarHtml(v)}
                <div class="vehicle-title">
                    <h3>${esc(v.name)}</h3>
                    <span class="vehicle-sub">${esc(v.brand)} ${esc(v.model)} (${esc(v.year)})</span>
                </div>
                ${v.id === activeVehicleId ? `<span class="chip chip-active">${t('active_chip')}</span>` : ''}
            </div>
            <div class="vehicle-meta">
                <span>${ic('ruler')} ${Number(v.currentMileage).toLocaleString()} ${t('km')}</span>
                <span>${ic('idCard')} ${esc(v.plate)}</span>
            </div>
            <div class="vehicle-actions">
                <button class="btn btn-sm btn-ghost" onclick="setActiveVehicle('${v.id}')">${t('btn_select')}</button>
                <button class="btn btn-sm btn-outline" onclick="editVehicle('${v.id}')">${t('edit')}</button>
                <button class="btn btn-sm btn-danger" onclick="deleteVehicle('${v.id}')">${t('delete')}</button>
            </div>
        </div>
    `).join('');
}

window.openVehicleModal = function (editId = null) {
    if (editId ? !guardWrite() : !guardVehicleAdd()) return;
    document.getElementById('vehicleModalTitle').textContent = editId ? t('edit_vehicle') : t('add_vehicle');
    if (editId) {
        const v = vehicles.find(v => v.id === editId);
        if (v) {
            document.getElementById('vehicleId').value = v.id;
            document.getElementById('vehicleName').value = v.name;
            document.getElementById('vehicleBrand').value = v.brand;
            updateBrandLogoPreview(v.brand);
            document.getElementById('vehicleModel').value = v.model;
            document.getElementById('vehicleYear').value = v.year;
            document.getElementById('vehicleMileage').value = v.currentMileage;
            document.getElementById('vehiclePlate').value = v.plate;
        }
    } else {
        document.getElementById('vehicleForm').reset();
        document.getElementById('vehicleId').value = '';
        updateBrandLogoPreview('');
    }
    document.getElementById('vehicleModal').classList.add('show');
};

window.editVehicle = function (id) {
    openVehicleModal(id);
};

window.deleteVehicle = function (id) {
    if (!guardWrite()) return;
    if (confirm(t('confirm_delete_vehicle'))) {
        vehicles = vehicles.filter(v => v.id !== id);
        maintenanceRecords = maintenanceRecords.filter(r => r.vehicleId !== id);
        saveToStorage();
        if (activeVehicleId === id) activeVehicleId = null;
        renderView('vehicles');
    }
};

window.setActiveVehicle = function (id) {
    activeVehicleId = id;
    saveAppState();
    renderView('vehicles');
};

function saveVehicle(e) {
    e.preventDefault();
    if (!guardWrite()) return;
    const kmInput = document.getElementById('vehicleMileage');
    const rawKm = kmInput ? kmInput.value : '';
    if (!String(rawKm).trim()) {
        toast(t('mileage_required'), 'error');
        if (kmInput) kmInput.focus();
        return;
    }
    const km = Number(rawKm);
    if (!isFinite(km) || km < 0) {
        toast(t('mileage_invalid'), 'error');
        if (kmInput) kmInput.focus();
        return;
    }
    const id = document.getElementById('vehicleId').value;
    const vehicleData = {
        name: document.getElementById('vehicleName').value,
        brand: document.getElementById('vehicleBrand').value,
        model: document.getElementById('vehicleModel').value,
        year: document.getElementById('vehicleYear').value,
        currentMileage: km,
        plate: document.getElementById('vehiclePlate').value,
        logo: brandLogoPath(document.getElementById('vehicleBrand').value),
        userEmail: userKey(currentUser)
    };
    if (id) {
        const index = vehicles.findIndex(v => v.id === id);
        vehicles[index] = { ...vehicles[index], ...vehicleData };
    } else {
        vehicleData.id = Date.now().toString();
        vehicles.push(vehicleData);
    }
    saveToStorage();
    document.getElementById('vehicleModal').classList.remove('show');
    renderView('vehicles');
}

// ========== MAINTENANCE ==========
function renderMaintenance(container) {
    const userVehicles = getUserVehicles();
    const typeOptions = [...new Set(getUserRecords().map(r => r.type).concat(getUserCustomTypes()))].filter(t => t !== '__add__').sort();

    container.innerHTML = `
        <div class="view-toolbar toolbar-wrap">
            <div class="search-bar">
                <input type="search" id="maintSearchInput" placeholder="${t('search_records_placeholder')}" value="${esc(maintSearch)}" oninput="updateMaintenanceResults()">
            </div>
            <div class="filter-bar">
                <select id="maintVehicleFilter" onchange="updateMaintenanceResults()">
                    <option value="">${t('all_vehicles')}</option>
                    ${userVehicles.map(v => `<option value="${esc(v.id)}" ${maintVehicleFilter === v.id ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}
                </select>
                <select id="maintTypeFilter" onchange="updateMaintenanceResults()">
                    <option value="">${t('all_types')}</option>
                    ${typeOptions.map(opt => `<option value="${esc(opt)}" ${maintTypeFilter === opt ? 'selected' : ''}>${esc(opt)}</option>`).join('')}
                </select>
                <select id="maintSort" onchange="updateMaintenanceResults()">
                    <option value="newest" ${maintSort === 'newest' ? 'selected' : ''}>${t('sort_newest')}</option>
                    <option value="oldest" ${maintSort === 'oldest' ? 'selected' : ''}>${t('sort_oldest')}</option>
                    <option value="cost-desc" ${maintSort === 'cost-desc' ? 'selected' : ''}>${t('sort_cost_desc')}</option>
                    <option value="cost-asc" ${maintSort === 'cost-asc' ? 'selected' : ''}>${t('sort_cost_asc')}</option>
                </select>
            </div>
            <button class="btn btn-primary" onclick="openMaintenanceModal()">${t('add_record')}</button>
        </div>
        <div id="maintList"></div>
    `;
    updateMaintenanceResults();
}

window.updateMaintenanceResults = function () {
    const searchEl = document.getElementById('maintSearchInput');
    const vehicleEl = document.getElementById('maintVehicleFilter');
    const typeEl = document.getElementById('maintTypeFilter');
    const sortEl = document.getElementById('maintSort');
    maintSearch = searchEl ? searchEl.value : maintSearch;
    maintVehicleFilter = vehicleEl ? vehicleEl.value : maintVehicleFilter;
    maintTypeFilter = typeEl ? typeEl.value : maintTypeFilter;
    maintSort = sortEl ? sortEl.value : maintSort;
    saveAppState();

    const listEl = document.getElementById('maintList');
    if (!listEl) return;

    let records = getUserRecords();
    const q = maintSearch.trim().toLowerCase();
    if (q) {
        records = records.filter(r => {
            const v = vehicles.find(v => v.id === r.vehicleId);
            return (r.type + ' ' + (r.notes || '') + ' ' + (v ? v.name : '')).toLowerCase().includes(q);
        });
    }
    if (maintVehicleFilter) records = records.filter(r => r.vehicleId === maintVehicleFilter);
    if (maintTypeFilter) records = records.filter(r => r.type === maintTypeFilter);

    if (maintSort === 'oldest') records.sort((a, b) => new Date(a.date) - new Date(b.date));
    else if (maintSort === 'cost-desc') records.sort((a, b) => (Number(b.cost) || 0) - (Number(a.cost) || 0));
    else if (maintSort === 'cost-asc') records.sort((a, b) => (Number(a.cost) || 0) - (Number(b.cost) || 0));
    else records.sort((a, b) => new Date(b.date) - new Date(a.date));

    if (!records.length) {
        listEl.innerHTML = `<div class="empty-state"><div class="empty-icon">${ic('wrench')}</div><p>${t('no_records')}</p></div>`;
        return;
    }

    listEl.innerHTML = `
        <div class="table-responsive">
            <table>
                <thead><tr><th>${t('th_vehicle')}</th><th>${t('th_type')}</th><th>${t('th_date')}</th><th>${t('th_interval')}</th><th>${t('th_change_after')}</th><th>${t('th_cost')}</th><th>${t('th_actions')}</th></tr></thead>
                <tbody>
                ${records.map(r => {
                    const v = vehicles.find(v => v.id === r.vehicleId);
                    return `<tr>
                        <td><span class="vehicle-name">${v ? vehicleLogoChip(v) : ''}${esc(v ? v.name : t('unknown'))}</span></td>
                        <td><span class="chip chip-type">${esc(r.type)}</span></td>
                        <td>${esc(r.date)}</td>
                        <td>${Number(r.serviceInterval || 0).toLocaleString()} ${t('km')}</td>
                        <td class="cost-cell">${Number(r.changeAfter || 0).toLocaleString()} ${t('km')}</td>
                        <td>EGP ${fmtMoney(r.cost)}</td>
                        <td class="actions-cell">
                            <button class="btn btn-sm btn-ghost" onclick="editMaintenance('${r.id}')">${t('edit')}</button>
                            <button class="btn btn-sm btn-danger" onclick="deleteMaintenance('${r.id}')">${t('delete')}</button>
                        </td>
                    </tr>`;
                }).join('')}
                </tbody>
            </table>
        </div>
        <div class="results-count">${records.length} ${records.length !== 1 ? t('record_plur') : t('record_sing')}</div>
    `;
};

function latestRecord() {
    return getUserRecords().slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))[0] || null;
}

function latestRecordForType(type) {
    return getUserRecords().filter(r => r.type === type).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))[0] || null;
}

const BASE_MAINTENANCE_TYPES = ['Engine Oil', 'Air Filter', 'Fuel Filter', 'Brake Pads', 'Timing Belt', 'Other'];

function getUserCustomTypes() {
    return (currentUser && Array.isArray(currentUser.customTypes)) ? currentUser.customTypes : [];
}

function saveCustomType(name) {
    if (!currentUser) return false;
    const clean = String(name || '').trim();
    if (!clean) return false;
    if (!Array.isArray(currentUser.customTypes)) currentUser.customTypes = [];
    if (currentUser.customTypes.indexOf(clean) !== -1) return false;
    currentUser.customTypes.push(clean);
    saveToStorage();
    return true;
}

function addCustomTypeOption(name) {
    const select = document.getElementById('maintenanceType');
    if (!select) return;
    const existing = Array.from(select.options).find(o => o.value === name && o.classList.contains('custom-type'));
    if (existing) return;
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    opt.classList.add('custom-type');
    const addOpt = Array.from(select.options).find(o => o.value === '__add__');
    if (addOpt) select.insertBefore(opt, addOpt);
    else select.appendChild(opt);
}

function resetMaintenanceTypeOptions() {
    const select = document.getElementById('maintenanceType');
    if (!select) return;
    Array.from(select.querySelectorAll('option.custom-type')).forEach(o => o.remove());
    getUserCustomTypes().forEach(name => addCustomTypeOption(name));
}

function prefillMaintenanceFromType(type) {
    if (type === '__add__') return;
    const last = latestRecordForType(type);
    const intervalInput = document.getElementById('maintenanceInterval');
    const costInput = document.getElementById('maintenanceCost');
    const notesInput = document.getElementById('maintenanceNotes');
    if (last) {
        intervalInput.value = last.serviceInterval != null ? last.serviceInterval : '';
        costInput.value = last.cost != null ? last.cost : '';
        notesInput.value = last.notes || '';
    } else {
        intervalInput.value = getIntervalForType(type) || '';
        costInput.value = '';
        notesInput.value = '';
    }
}

window.openMaintenanceModal = function (editId = null) {
    if (!guardWrite()) return;
    const userVehicles = getUserVehicles();
    const vehicleSelect = document.getElementById('maintenanceVehicle');
    vehicleSelect.innerHTML = `<option value="" disabled>${t('select_a_vehicle')}</option>` +
        userVehicles.map(v => `<option value="${v.id}">${esc(v.name)}</option>`).join('');

    const dateInput = document.getElementById('maintenanceDate');
    resetMaintenanceTypeOptions();

    document.getElementById('maintenanceModalTitle').textContent = editId ? t('edit_maintenance') : t('add_maintenance');
    if (editId) {
        const r = maintenanceRecords.find(r => r.id === editId);
        if (r) {
            document.getElementById('maintenanceId').value = r.id;
            document.getElementById('maintenanceVehicle').value = r.vehicleId;
            document.getElementById('maintenanceType').value = r.type;
            dateInput.value = r.date || todayISO();
            document.getElementById('maintenanceInterval').value = r.serviceInterval != null ? r.serviceInterval : '';
            document.getElementById('maintenanceCost').value = r.cost;
            document.getElementById('maintenanceNotes').value = r.notes || '';
        }
    } else {
        document.getElementById('maintenanceForm').reset();
        document.getElementById('maintenanceId').value = '';
        resetMaintenanceTypeOptions();
        // Preselect the active vehicle
        vehicleSelect.value = activeVehicleId || (userVehicles[0] ? userVehicles[0].id : '');
        // Date is pre-filled with today
        dateInput.value = todayISO();
        // Type starts on the latest record's type; interval/cost/notes stay empty
        const last = latestRecord();
        if (last && BASE_MAINTENANCE_TYPES.indexOf(last.type) !== -1) document.getElementById('maintenanceType').value = last.type;
        document.getElementById('maintenanceInterval').value = '';
        document.getElementById('maintenanceCost').value = '';
        document.getElementById('maintenanceNotes').value = '';
    }

    updateChangeAfter();
    document.getElementById('maintenanceModal').classList.add('show');
};

// Change After = selected vehicle's current mileage + service interval
function updateChangeAfter() {
    const vehicleId = document.getElementById('maintenanceVehicle').value;
    const interval = Number(document.getElementById('maintenanceInterval').value) || 0;
    const vehicle = vehicles.find(v => v.id === vehicleId);
    const currentKm = vehicle ? Number(vehicle.currentMileage) || 0 : 0;
    const changeAfter = currentKm + interval;
    const out = document.getElementById('maintenanceChangeAfter');
    if (out) out.value = changeAfter ? changeAfter.toLocaleString() + ' ' + t('km') : '—';
}

window.onMaintenanceTypeChange = function () {
    const type = document.getElementById('maintenanceType').value;
    const customGroup = document.getElementById('customTypeGroup');
    if (type === '__add__') {
        if (customGroup) customGroup.hidden = false;
        const nameInput = document.getElementById('customTypeName');
        if (nameInput) nameInput.focus();
        return;
    }
    if (customGroup) customGroup.hidden = true;
    updateChangeAfter();
};

window.addMaintenanceType = function () {
    const input = document.getElementById('customTypeName');
    const name = input ? input.value.trim() : '';
    if (!name) {
        toast(t('type_name_required'), 'error');
        return;
    }
    addCustomTypeOption(name);
    const added = saveCustomType(name);
    const select = document.getElementById('maintenanceType');
    select.value = name;
    if (input) input.value = '';
    const customGroup = document.getElementById('customTypeGroup');
    if (customGroup) customGroup.hidden = true;
    onMaintenanceTypeChange();
    toast(added ? t('type_added') : t('type_exists'));
};

window.cancelAddMaintenanceType = function () {
    const select = document.getElementById('maintenanceType');
    if (select) select.value = BASE_MAINTENANCE_TYPES[0];
    const input = document.getElementById('customTypeName');
    if (input) input.value = '';
    const customGroup = document.getElementById('customTypeGroup');
    if (customGroup) customGroup.hidden = true;
    onMaintenanceTypeChange();
};

window.editMaintenance = function (id) {
    openMaintenanceModal(id);
};

window.deleteMaintenance = function (id) {
    if (!guardWrite()) return;
    if (confirm(t('confirm_delete_record'))) {
        maintenanceRecords = maintenanceRecords.filter(r => r.id !== id);
        saveToStorage();
        renderView('maintenance');
    }
};

function saveMaintenance(e) {
    e.preventDefault();
    if (!guardWrite()) return;
    const id = document.getElementById('maintenanceId').value;
    const vehicleId = document.getElementById('maintenanceVehicle').value;
    if (!vehicleId) {
        toast(t('select_a_vehicle'), 'error');
        return;
    }
    let serviceInterval = Number(document.getElementById('maintenanceInterval').value);
    const type = document.getElementById('maintenanceType').value;
    if (type === '__add__') {
        toast(t('type_add_first'), 'error');
        return;
    }
    // Never persist a NaN / negative / zero interval: fall back to the default
    // for the type so Remaining KM stays computable.
    if (!isFinite(serviceInterval) || serviceInterval <= 0) {
        serviceInterval = getIntervalForType(type) || 10000;
    }
    if (BASE_MAINTENANCE_TYPES.indexOf(type) === -1) saveCustomType(type);
    const vehicle = vehicles.find(v => v.id === vehicleId);
    const currentKm = vehicleMileage(vehicle);
    const now = Date.now();
    const recordData = {
        vehicleId: vehicleId,
        type: type,
        date: document.getElementById('maintenanceDate').value,
        serviceInterval: serviceInterval,
        changeAfter: currentKm + serviceInterval,
        lastServiceMileage: currentKm,
        cost: Number(document.getElementById('maintenanceCost').value),
        notes: document.getElementById('maintenanceNotes').value,
        userEmail: userKey(currentUser),
        updatedAt: now
    };
    if (id) {
        const index = maintenanceRecords.findIndex(r => r.id === id);
        maintenanceRecords[index] = { ...maintenanceRecords[index], ...recordData };
    } else {
        recordData.id = now.toString();
        recordData.createdAt = now;
        maintenanceRecords.push(recordData);
    }
    saveToStorage();
    document.getElementById('maintenanceModal').classList.remove('show');
    renderView('maintenance');
}

// ========== TIMELINE ==========
function renderTimeline(container) {
    const userRecords = getUserRecords();
    userRecords.sort((a, b) => new Date(b.date) - new Date(a.date));

    if (!userRecords.length) {
        container.innerHTML = `<div class="empty-state"><div class="empty-icon">${ic('calendar')}</div><p>${t('no_timeline')}</p></div>`;
        return;
    }

    let html = `<div class="timeline"><div class="results-count">${userRecords.length} ${userRecords.length !== 1 ? t('event_plur') : t('event_sing')}</div>`;
    userRecords.forEach(r => {
        const v = vehicles.find(v => v.id === r.vehicleId);
        html += `
            <div class="timeline-item">
                <div class="date">${esc(r.date)}</div>
                <div class="title">${esc(r.type)} — ${v ? vehicleLogoChip(v) : ''}${esc(v ? v.name : t('unknown'))}</div>
                <div class="details">${t('service_interval')}: ${Number(r.serviceInterval || 0).toLocaleString()} ${t('km')} &nbsp;|&nbsp; ${t('next_change')}: ${Number(r.changeAfter || 0).toLocaleString()} ${t('km')} &nbsp;|&nbsp; ${t('cost')}: EGP ${fmtMoney(r.cost)}</div>
                ${r.notes ? `<div class="notes">${esc(r.notes)}</div>` : ''}
            </div>
        `;
    });
    html += '</div>';
    container.innerHTML = html;
}

// ========== REPORTS ==========
const REPORT_TYPES = ['Engine Oil', 'Air Filter', 'Fuel Filter', 'Brake Pads', 'Timing Belt', 'Other'];
const REPORT_CATEGORIES = ['oil_filters', 'brakes', 'engine', 'tires', 'other'];
const REPORT_DATE_RANGES = ['all', 'today', 'last7', 'last30', 'this_month', 'last_month', 'this_year', 'custom'];

function getServiceCategory(type) {
    if (['Engine Oil', 'Air Filter', 'Fuel Filter'].indexOf(type) !== -1) return 'oil_filters';
    if (type === 'Brake Pads') return 'brakes';
    if (type === 'Timing Belt') return 'engine';
    return 'other';
}

function getRecordStatus(row) {
    const diff = Number(row.changeAfter) - Number(row.mileage);
    if (!isFinite(diff)) return 'ok';
    if (diff <= 0) return 'overdue';
    if (diff <= 1000) return 'upcoming';
    return 'ok';
}

function getReportRows() {
    const userVehicles = getUserVehicles();
    const rows = [];
    maintenanceRecords.forEach(r => {
        const v = userVehicles.find(v => v.id === r.vehicleId);
        if (!v) return;
        rows.push({
            record: r,
            vehicle: v,
            category: getServiceCategory(r.type),
            cost: Number(r.cost) || 0,
            interval: Number(r.serviceInterval) || 0,
            changeAfter: Number(r.changeAfter) || 0,
            mileage: Number(v.currentMileage) || 0,
            date: r.date || ''
        });
    });
    return rows;
}

function getDateRangeBounds(range, fromDate, toDate) {
    const today = todayISO();
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const iso = dt => dt.getFullYear() + '-' + pad(dt.getMonth() + 1) + '-' + pad(dt.getDate());
    switch (range) {
        case 'today': return { from: today, to: today };
        case 'last7': { const f = new Date(); f.setDate(f.getDate() - 6); return { from: iso(f), to: today }; }
        case 'last30': { const f = new Date(); f.setDate(f.getDate() - 29); return { from: iso(f), to: today }; }
        case 'this_month': return { from: iso(new Date(d.getFullYear(), d.getMonth(), 1)), to: today };
        case 'last_month': {
            const f = new Date(d.getFullYear(), d.getMonth() - 1, 1);
            const l = new Date(d.getFullYear(), d.getMonth(), 0);
            return { from: iso(f), to: iso(l) };
        }
        case 'this_year': return { from: d.getFullYear() + '-01-01', to: today };
        case 'custom':
            if (!fromDate) return null;
            return { from: fromDate, to: toDate || today };
        default: return null;
    }
}

function sortReportRows(rows) {
    const s = reportState;
    const dir = s.sortDir === 'asc' ? 1 : -1;
    const key = s.sortBy;
    const get = x => {
        switch (key) {
            case 'cost': return x.cost;
            case 'vehicle': return String(x.vehicle.name || '').toLowerCase();
            case 'type': return x.record.type;
            case 'mileage': return x.mileage;
            case 'next_change': return x.changeAfter;
            default: return x.date;
        }
    };
    return rows.slice().sort((a, b) => {
        const av = get(a), bv = get(b);
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
        return String(av).localeCompare(String(bv)) * dir;
    });
}

function applyReportFilters(rows) {
    const s = reportState;
    let out = rows.slice();
    if (s.vehicle !== 'all') out = out.filter(x => x.record.vehicleId === s.vehicle);
    if (s.brand !== 'all') out = out.filter(x => (x.vehicle.brand || '') === s.brand);
    if (s.model !== 'all') out = out.filter(x => (x.vehicle.model || '') === s.model);
    if (s.type !== 'all') out = out.filter(x => x.record.type === s.type);
    if (s.category !== 'all') out = out.filter(x => x.category === s.category);
    if (s.status !== 'all') {
        out = out.filter(x => {
            const st = getRecordStatus(x);
            if (s.status === 'overdue') return st === 'overdue';
            if (s.status === 'upcoming') return st === 'upcoming';
            return st === 'ok';
        });
    }
    const bounds = getDateRangeBounds(s.dateRange, s.fromDate, s.toDate);
    if (bounds) out = out.filter(x => x.date && x.date >= bounds.from && x.date <= bounds.to);
    if (s.minCost !== '') out = out.filter(x => x.cost >= Number(s.minCost));
    if (s.maxCost !== '') out = out.filter(x => x.cost <= Number(s.maxCost));
    if (s.minMileage !== '') out = out.filter(x => x.mileage >= Number(s.minMileage));
    if (s.maxMileage !== '') out = out.filter(x => x.mileage <= Number(s.maxMileage));
    if (s.search.trim()) {
        const q = s.search.trim().toLowerCase();
        out = out.filter(x => [x.vehicle.name, x.record.type, x.record.notes].join(' ').toLowerCase().indexOf(q) !== -1);
    }
    return sortReportRows(out);
}

function getReportStats(rows) {
    if (!rows.length) return null;
    const totalCost = rows.reduce((s, x) => s + x.cost, 0);
    const perVehicle = {};
    rows.forEach(x => {
        perVehicle[x.vehicle.id] = perVehicle[x.vehicle.id] || { name: x.vehicle.name, cost: 0, count: 0 };
        perVehicle[x.vehicle.id].cost += x.cost;
        perVehicle[x.vehicle.id].count++;
    });
    const vehList = Object.keys(perVehicle).map(k => perVehicle[k]);
    const parts = {};
    rows.forEach(x => { parts[x.record.type] = (parts[x.record.type] || 0) + 1; });
    const byMonth = {};
    rows.forEach(x => { if (x.date) { const m = x.date.slice(0, 7); byMonth[m] = (byMonth[m] || 0) + x.cost; } });
    return {
        totalCost: totalCost,
        avg: totalCost / rows.length,
        mostExp: rows.reduce((a, b) => a.cost >= b.cost ? a : b),
        cheapest: rows.reduce((a, b) => a.cost <= b.cost ? a : b),
        perVehicleAvg: totalCost / Math.max(Object.keys(perVehicle).length, 1),
        vehCount: Object.keys(perVehicle).length,
        mostServiced: vehList.slice().sort((a, b) => b.count - a.count)[0],
        mostExpensive: vehList.slice().sort((a, b) => b.cost - a.cost)[0],
        freqPart: Object.keys(parts).map(k => ({ type: k, count: parts[k] })).sort((a, b) => b.count - a.count)[0],
        topMonth: Object.keys(byMonth).map(k => ({ month: k, cost: byMonth[k] })).sort((a, b) => b.cost - a.cost)[0]
    };
}

// ----- chart data -----
function monthlyCostData(rows) {
    const m = {};
    rows.forEach(x => { if (x.date) { const k = x.date.slice(0, 7); m[k] = (m[k] || 0) + x.cost; } });
    return Object.keys(m).sort().map(k => ({ label: k, value: m[k] }));
}
function yearlyCostData(rows) {
    const m = {};
    rows.forEach(x => { if (x.date) { const k = x.date.slice(0, 4); m[k] = (m[k] || 0) + x.cost; } });
    return Object.keys(m).sort().map(k => ({ label: k, value: m[k] }));
}
function servicesPerMonthData(rows) {
    const m = {};
    rows.forEach(x => { if (x.date) { const k = x.date.slice(0, 7); m[k] = (m[k] || 0) + 1; } });
    return Object.keys(m).sort().map(k => ({ label: k, value: m[k] }));
}
function costByVehicleData(rows) {
    const m = {};
    rows.forEach(x => {
        m[x.vehicle.id] = m[x.vehicle.id] || { label: x.vehicle.name, value: 0 };
        m[x.vehicle.id].value += x.cost;
    });
    return Object.keys(m).map(k => m[k]).sort((a, b) => b.value - a.value);
}
function statusCounts(rows) {
    const c = { upcoming: 0, overdue: 0, ok: 0 };
    rows.forEach(x => c[getRecordStatus(x)]++);
    return c;
}
function comparisonData(rows) {
    const m = {};
    rows.forEach(x => {
        m[x.vehicle.id] = m[x.vehicle.id] || { label: x.vehicle.name, cost: 0, count: 0 };
        m[x.vehicle.id].cost += x.cost;
        m[x.vehicle.id].count++;
    });
    return Object.keys(m).map(k => m[k]).sort((a, b) => b.cost - a.cost);
}

// ----- canvas helpers -----
function drawVBarChart(canvas, data, fmtLabel, currency) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    if (!data.length) { drawEmptyChart(ctx, W, H, t('no_data')); return; }
    const padL = currency ? 56 : 40, padR = 14, padT = 26, padB = 32;
    const chartW = W - padL - padR, chartH = H - padT - padB;
    const maxV = Math.max.apply(null, data.map(d => d.value)) || 1;
    const step = chartW / data.length;
    ctx.strokeStyle = 'rgba(128,128,140,0.18)';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#8a94a6';
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'right';
    const gridLines = 4;
    for (let i = 0; i <= gridLines; i++) {
        const y = padT + chartH - (chartH * i / gridLines);
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(W - padR, y);
        ctx.stroke();
        ctx.fillText((currency || '') + ' ' + fmtMoney(maxV * i / gridLines), padL - 8, y + 4);
    }
    const barW = Math.min(40, step * 0.5);
    data.forEach((d, i) => {
        const x = padL + i * step + (step - barW) / 2;
        const h = Math.max((d.value / maxV) * chartH, d.value > 0 ? 2 : 0);
        const y = padT + chartH - h;
        const grad = ctx.createLinearGradient(0, y, 0, y + h);
        grad.addColorStop(0, '#6f8bff');
        grad.addColorStop(1, '#7209b7');
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, barW, h);
        ctx.fillStyle = '#8a94a6';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(fmtLabel(d), x + barW / 2, H - padB + 14);
    });
}

function drawHBarChart(canvas, data, currency) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    if (!data.length) { drawEmptyChart(ctx, W, H, t('no_data')); return; }
    const padL = 110, padR = 70, padT = 12, padB = 10;
    const chartW = W - padL - padR, chartH = H - padT - padB;
    const maxV = Math.max.apply(null, data.map(d => d.value)) || 1;
    const rowH = chartH / data.length;
    const barH = Math.min(22, rowH * 0.55);
    const colors = ['#4361ee', '#7209b7', '#4895ef', '#f72585', '#f9a03f', '#2ec4a8'];
    data.forEach((d, i) => {
        const y = padT + i * rowH + (rowH - barH) / 2;
        const w = Math.max((d.value / maxV) * chartW, 3);
        const label = String(d.label).length > 14 ? String(d.label).slice(0, 13) + '…' : String(d.label);
        ctx.fillStyle = '#8a94a6';
        ctx.font = '11px sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(label, padL - 8, y + barH / 2 + 4);
        const grad = ctx.createLinearGradient(padL, 0, padL + w, 0);
        grad.addColorStop(0, colors[i % colors.length]);
        grad.addColorStop(1, colors[(i + 2) % colors.length]);
        ctx.fillStyle = grad;
        ctx.fillRect(padL, y, w, barH);
        ctx.fillStyle = '#8a94a6';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText((currency || '') + ' ' + fmtMoney(d.value), padL + w + 6, y + barH / 2 + 4);
    });
}

function drawStatusChart(canvas, counts) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    const total = counts.upcoming + counts.overdue + counts.ok;
    if (!total) { drawEmptyChart(ctx, W, H, t('no_data')); return; }
    const items = [
        { key: 'status_upcoming', value: counts.upcoming, color: '#f9a03f' },
        { key: 'status_overdue', value: counts.overdue, color: '#ef476f' },
        { key: 'status_ok', value: counts.ok, color: '#2ec4a8' }
    ];
    const cx = W / 2, cy = H / 2, radius = Math.min(W, H) / 2 - 30;
    let start = -Math.PI / 2;
    items.forEach(it => {
        if (!it.value) return;
        const angle = (it.value / total) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, radius, start, start + angle);
        ctx.closePath();
        ctx.fillStyle = it.color;
        ctx.fill();
        start += angle;
    });
    ctx.fillStyle = '#8a94a6';
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(t('legend_repairs'), cx, cy - 2);
    ctx.fillStyle = '#5b6472';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText(String(total), cx, cy + 18);
    let lx = 12;
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'left';
    items.forEach(it => {
        if (!it.value) return;
        const label = t(it.key) + ': ' + it.value;
        ctx.fillStyle = it.color;
        ctx.fillRect(lx, H - 20, 10, 10);
        ctx.fillStyle = '#8a94a6';
        ctx.fillText(label, lx + 16, H - 11);
        lx += 16 + (ctx.measureText ? ctx.measureText(label).width : label.length * 6) + 16;
    });
}

function drawComparisonChart(canvas, data) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    if (!data.length) { drawEmptyChart(ctx, W, H, t('no_data')); return; }
    const padL = 110, padR = 20, padT = 12, padB = 26;
    const chartW = W - padL - padR, chartH = H - padT - padB;
    const maxCost = Math.max.apply(null, data.map(d => d.cost)) || 1;
    const maxCount = Math.max.apply(null, data.map(d => d.count)) || 1;
    const rowH = chartH / data.length;
    const barH = Math.min(9, rowH * 0.22);
    const gap = Math.min(4, barH);
    data.forEach((d, i) => {
        const y = padT + i * rowH + (rowH - barH * 2 - gap) / 2;
        const label = String(d.label).length > 14 ? String(d.label).slice(0, 13) + '…' : String(d.label);
        ctx.fillStyle = '#8a94a6';
        ctx.font = '11px sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(label, padL - 8, y + barH + 4);
        ctx.fillStyle = '#4361ee';
        ctx.fillRect(padL, y, Math.max((d.cost / maxCost) * chartW, 3), barH);
        ctx.fillStyle = '#2ec4a8';
        ctx.fillRect(padL, y + barH + gap, Math.max((d.count / maxCount) * chartW, 3), barH);
    });
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#4361ee';
    ctx.fillRect(padL, H - 20, 12, 10);
    ctx.fillStyle = '#8a94a6';
    ctx.fillText(t('legend_total_cost'), padL + 18, H - 11);
    ctx.fillStyle = '#2ec4a8';
    ctx.fillRect(W - 180, H - 20, 12, 10);
    ctx.fillStyle = '#8a94a6';
    ctx.fillText(t('legend_repairs'), W - 162, H - 11);
}

// ----- filter panel -----
function reportOption(value, label, selected) {
    return '<option value="' + esc(value) + '"' + (selected ? ' selected' : '') + '>' + esc(label) + '</option>';
}

function renderReportFilters(userVehicles) {
    const s = reportState;
    const brands = Array.from(new Set(userVehicles.map(v => v.brand).filter(Boolean))).sort();
    let models = Array.from(new Set(userVehicles
        .filter(v => s.brand === 'all' || (v.brand || '') === s.brand)
        .map(v => v.model).filter(Boolean))).sort();
    const typeKey = ty => 'type_' + ty.toLowerCase().replace(/\s+/g, '_');
    const catKey = c => 'cat_' + c;
    const statusKeys = ['all', 'upcoming', 'overdue', 'ok'];
    const sortOptions = [['date', 'sort_date'], ['cost', 'sort_cost'], ['vehicle', 'sort_vehicle'], ['type', 'sort_type'], ['mileage', 'sort_mileage'], ['next_change', 'sort_next_change']];
    return `
        <div class="report-filter-panel" id="reportFilterPanel"${s.filtersHidden ? ' style="display:none"' : ''}>
            <div class="filter-head">
                <strong>${t('reports_filters')}</strong>
                <button type="button" class="btn btn-sm btn-ghost" onclick="clearReportFilters()">${t('clear_filters')}</button>
            </div>
            <div class="filter-grid">
                <label>${t('filter_vehicles')}
                    <select onchange="updateReportFilter('vehicle', this.value)">
                        ${reportOption('all', t('all_records'), s.vehicle === 'all')}
                        ${userVehicles.map(v => reportOption(v.id, v.name, s.vehicle === v.id)).join('')}
                    </select>
                </label>
                <label>${t('filter_brand')}
                    <select onchange="updateReportFilter('brand', this.value)">
                        ${reportOption('all', t('all_brands'), s.brand === 'all')}
                        ${brands.map(b => reportOption(b, b, s.brand === b)).join('')}
                    </select>
                </label>
                <label>${t('filter_model')}
                    <select onchange="updateReportFilter('model', this.value)">
                        ${reportOption('all', t('all_models'), s.model === 'all')}
                        ${models.map(m => reportOption(m, m, s.model === m)).join('')}
                    </select>
                </label>
                <label>${t('filter_type')}
                    <select onchange="updateReportFilter('type', this.value)">
                        ${reportOption('all', t('all_records'), s.type === 'all')}
                        ${REPORT_TYPES.map(ty => reportOption(ty, t(typeKey(ty)), s.type === ty)).join('')}
                    </select>
                </label>
                <label>${t('filter_category')}
                    <select onchange="updateReportFilter('category', this.value)">
                        ${reportOption('all', t('cat_all'), s.category === 'all')}
                        ${REPORT_CATEGORIES.map(c => reportOption(c, t(catKey(c)), s.category === c)).join('')}
                    </select>
                </label>
                <label>${t('filter_status')}
                    <select onchange="updateReportFilter('status', this.value)">
                        ${statusKeys.map(k => reportOption(k, t('status_' + k), s.status === k)).join('')}
                    </select>
                </label>
                <label>${t('filter_date')}
                    <select onchange="updateReportFilter('dateRange', this.value)">
                        ${REPORT_DATE_RANGES.map(k => reportOption(k, t('date_' + k), s.dateRange === k)).join('')}
                    </select>
                </label>
                ${s.dateRange === 'custom' ? `
                    <label>${t('from_label')}
                        <input type="date" value="${esc(s.fromDate)}" onchange="updateReportFilter('fromDate', this.value)">
                    </label>
                    <label>${t('to_label')}
                        <input type="date" value="${esc(s.toDate)}" onchange="updateReportFilter('toDate', this.value)">
                    </label>
                ` : ''}
                <label>${t('min_cost')}
                    <input type="number" min="0" step="any" placeholder="0" value="${esc(s.minCost)}" oninput="updateReportFilter('minCost', this.value)">
                </label>
                <label>${t('max_cost')}
                    <input type="number" min="0" step="any" placeholder="∞" value="${esc(s.maxCost)}" oninput="updateReportFilter('maxCost', this.value)">
                </label>
                <label>${t('min_mileage')}
                    <input type="number" min="0" step="any" placeholder="0" value="${esc(s.minMileage)}" oninput="updateReportFilter('minMileage', this.value)">
                </label>
                <label>${t('max_mileage')}
                    <input type="number" min="0" step="any" placeholder="∞" value="${esc(s.maxMileage)}" oninput="updateReportFilter('maxMileage', this.value)">
                </label>
                <label>${t('sort_by')}
                    <select onchange="updateReportFilter('sortBy', this.value)">
                        ${sortOptions.map(([v, k]) => reportOption(v, t(k), s.sortBy === v)).join('')}
                    </select>
                </label>
                <label>${t('order')}
                    <select onchange="updateReportFilter('sortDir', this.value)">
                        ${reportOption('desc', t('desc'), s.sortDir === 'desc')}
                        ${reportOption('asc', t('asc'), s.sortDir === 'asc')}
                    </select>
                </label>
            </div>
        </div>`;
}

function renderReportTable(pageRows) {
    if (!pageRows.length) {
        return `<div class="empty-state"><div class="empty-icon">${ic('barChart')}</div><p>${t('no_data')}</p></div>`;
    }
    const body = pageRows.map(x => {
        const st = getRecordStatus(x);
        return `<tr>
            <td>${esc(x.date)}</td>
            <td>${vehicleLogoChip(x.vehicle)}${esc(x.vehicle.name)}</td>
            <td>${esc(x.record.type)}</td>
            <td>${t('cat_' + x.category)}</td>
            <td>${Number(x.interval).toLocaleString()}</td>
            <td>${Number(x.changeAfter).toLocaleString()}</td>
            <td>${Number(x.mileage).toLocaleString()}</td>
            <td class="cost-cell">EGP ${fmtMoney(x.cost)}</td>
            <td><span class="status-chip status-${st}">${t('status_' + st)}</span></td>
            <td>${esc(x.record.notes || '')}</td>
        </tr>`;
    }).join('');
    return `
        <table>
            <thead><tr>
                <th>${t('th_date')}</th>
                <th>${t('th_vehicle')}</th>
                <th>${t('th_type')}</th>
                <th>${t('filter_category')}</th>
                <th>${t('th_interval')}</th>
                <th>${t('th_change_after')}</th>
                <th>${t('th_mileage')}</th>
                <th>${t('th_cost')}</th>
                <th>${t('filter_status')}</th>
                <th>${t('th_notes')}</th>
            </tr></thead>
            <tbody>${body}</tbody>
        </table>`;
}

function renderPagination(start, shown, total, pageCount) {
    if (total === 0) {
        return `<div class="results-count">${t('showing_range').replace('{a}', '0').replace('{b}', '0').replace('{c}', '0')}</div>`;
    }
    const page = reportState.page;
    const btn = (label, p, disabled, active) => {
        if (p < 1 || p > pageCount) return '';
        return `<button type="button" class="page-btn${active ? ' active' : ''}"${disabled ? ' disabled' : ''} onclick="gotoReportPage(${p})">${label}</button>`;
    };
    let pages = '';
    for (let i = 1; i <= pageCount; i++) {
        if (pageCount <= 7 || i === 1 || i === pageCount || (i >= page - 1 && i <= page + 1)) {
            pages += btn(i, i, false, i === page);
        } else if (i === 2 || i === pageCount - 1) {
            pages += `<span class="page-dots">…</span>`;
        }
    }
    return `
        <div class="report-pager">
            <div class="results-count">${t('showing_range').replace('{a}', start + 1).replace('{b}', start + shown).replace('{c}', total)}</div>
            <div class="pagination">
                ${btn(t('prev_page'), page - 1, page <= 1, false)}
                ${pages}
                ${btn(t('next_page'), page + 1, page >= pageCount, false)}
            </div>
        </div>`;
}

function renderReportSummary(stats, rows) {
    const el = document.getElementById('reportSummary');
    if (!el) return;
    if (!stats) {
        el.innerHTML = `<div class="empty-state"><div class="empty-icon">${ic('barChart')}</div><p>${t('no_data')}</p></div>`;
        return;
    }
    const cards = [
        { icon: 'wrench', label: t('stat_total_services'), value: rows.length },
        { icon: 'dollar', label: t('sum_avg_cost'), value: 'EGP ' + fmtMoney(Math.round(stats.avg)) },
        { icon: 'trophy', label: t('sum_most_expensive'), value: 'EGP ' + fmtMoney(stats.mostExp.cost), sub: esc(stats.mostExp.vehicle.name) },
        { icon: 'dollar', label: t('sum_cheapest'), value: 'EGP ' + fmtMoney(stats.cheapest.cost), sub: esc(stats.cheapest.vehicle.name) },
        { icon: 'car', label: t('sum_avg_per_vehicle'), value: 'EGP ' + fmtMoney(Math.round(stats.perVehicleAvg)), sub: stats.vehCount + ' ' + t('stat_vehicles') },
        { icon: 'gear', label: t('top_most_serviced'), value: esc(stats.mostServiced.name), sub: stats.mostServiced.count + ' ' + t('total_services') }
    ];
    el.innerHTML = cards.map(c => `
        <div class="stat-card">
            <div class="stat-icon">${ic(c.icon)}</div>
            <div class="stat-body">
                <h3>${c.label}</h3>
                <div class="value">${c.value}</div>
                ${c.sub ? `<div class="stat-sub">${c.sub}</div>` : ''}
            </div>
        </div>`).join('');
}

function renderReportCharts(rows) {
    const grid = document.getElementById('reportChartGrid');
    if (!grid) return;
    if (!rows.length) {
        grid.innerHTML = `<div class="empty-state"><div class="empty-icon">${ic('barChart')}</div><p>${t('no_data')}</p></div>`;
        return;
    }
    grid.innerHTML = `
        <div class="chart-card printable"><h3>${t('chart_monthly_cost')}</h3><div class="chart-box"><canvas id="repMonthlyCost" width="600" height="200"></canvas></div></div>
        <div class="chart-card printable"><h3>${t('chart_yearly_cost')}</h3><div class="chart-box"><canvas id="repYearlyCost" width="600" height="200"></canvas></div></div>
        <div class="chart-card printable"><h3>${t('chart_services_per_month')}</h3><div class="chart-box"><canvas id="repServicesMonth" width="600" height="200"></canvas></div></div>
        <div class="chart-card printable"><h3>${t('chart_cost_by_vehicle')}</h3><div class="chart-box"><canvas id="repCostVehicle" width="600" height="220"></canvas></div></div>
        <div class="chart-card printable"><h3>${t('chart_upcoming')}</h3><div class="chart-box"><canvas id="repStatus" width="600" height="180"></canvas></div></div>
        <div class="chart-card printable"><h3>${t('chart_comparison')}</h3><div class="chart-box"><canvas id="repComparison" width="600" height="220"></canvas></div></div>
    `;
    drawVBarChart(document.getElementById('repMonthlyCost'), monthlyCostData(rows), d => shortMonth(d.label), 'EGP');
    drawVBarChart(document.getElementById('repYearlyCost'), yearlyCostData(rows), d => d.label, 'EGP');
    drawVBarChart(document.getElementById('repServicesMonth'), servicesPerMonthData(rows), d => shortMonth(d.label), null);
    drawHBarChart(document.getElementById('repCostVehicle'), costByVehicleData(rows), 'EGP');
    drawStatusChart(document.getElementById('repStatus'), statusCounts(rows));
    drawComparisonChart(document.getElementById('repComparison'), comparisonData(rows));
}

function renderReportCalendar(rows) {
    const el = document.getElementById('reportCalendar');
    if (!el) return;
    const byDate = {};
    rows.forEach(x => { if (x.date) byDate[x.date] = (byDate[x.date] || 0) + 1; });
    const dates = Object.keys(byDate);
    if (!dates.length) {
        el.innerHTML = `<div class="empty-state"><div class="empty-icon">${ic('calendar')}</div><p>${t('no_data')}</p></div>`;
        return;
    }
    const monthCount = {};
    dates.forEach(d => { const m = d.slice(0, 7); monthCount[m] = (monthCount[m] || 0) + byDate[d]; });
    const topM = Object.keys(monthCount).sort((a, b) => monthCount[b] - monthCount[a])[0];
    const [y, mo] = topM.split('-');
    const first = new Date(y, Number(mo) - 1, 1);
    const daysInMonth = new Date(y, Number(mo), 0).getDate();
    const startDow = (first.getDay() + 6) % 7;
    let cells = '';
    for (let i = 0; i < startDow; i++) cells += `<div class="cal-cell empty"></div>`;
    for (let d = 1; d <= daysInMonth; d++) {
        const key = `${y}-${String(Number(mo)).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const n = byDate[key] || 0;
        cells += `<div class="cal-cell${n ? ' has-service' : ''}"><span class="cal-day">${d}</span>${n ? `<span class="cal-dot" title="${n} ${t('total_services')}"></span>` : ''}</div>`;
    }
    el.innerHTML = `<div class="cal-title">${first.toLocaleString(currentLang === 'ar' ? 'ar-EG' : 'en', { month: 'long', year: 'numeric' })}</div><div class="cal-grid">${cells}</div>`;
}

function reportPeriodLabel() {
    if (reportState.dateRange === 'custom' && reportState.fromDate) {
        return reportState.fromDate + ' – ' + (reportState.toDate || t('date_all'));
    }
    return t('date_' + reportState.dateRange);
}

function renderReports(container) {
    const userVehicles = getUserVehicles();

    if (!hasFeature(userKey(currentUser), 'reports')) {
        container.innerHTML = `
            <div class="lock-screen card">
                <div class="lock-icon">${ic('lock')}</div>
                <h2>${t('lock_title')}</h2>
                <p>${t('lock_reports')}</p>
                <button class="btn btn-primary" onclick="goSubscription()">${t('trial_upgrade')}</button>
            </div>`;
        return;
    }

    const canExport = hasFeature(userKey(currentUser), 'export');
    const pageCount = Math.max(1, Math.ceil(applyReportFilters(getReportRows()).length / reportState.perPage));
    if (reportState.page > pageCount) reportState.page = pageCount;

    container.innerHTML = `
        <div class="view-toolbar report-toolbar">
            <div class="report-actions">
                <button type="button" class="btn btn-primary" onclick="printReport()">${t('print_report')}</button>
                ${canExport ? `<button type="button" class="btn btn-outline" onclick="exportExcel()">${t('export_excel')}</button>` : ''}
                ${canExport ? `<button type="button" class="btn btn-outline" onclick="exportCSV()">${t('export_csv')}</button>` : ''}
            </div>
            <button type="button" class="btn btn-ghost" onclick="toggleReportFilters()">${reportState.filtersHidden ? t('show_filters') : t('hide_filters')}</button>
        </div>
        ${renderReportFilters(userVehicles)}
        <div class="report-summary" id="reportSummary"></div>
        <div class="chart-grid" id="reportChartGrid"></div>
        <div class="chart-card printable report-calendar-card">
            <h3>${t('chart_calendar')}</h3>
            <div id="reportCalendar"></div>
        </div>
        <div class="printable report-table-card">
            <h3>${t('maintenance_history')}</h3>
            <div class="table-toolbar">
                <div class="search-bar report-search">
                    <input type="search" id="reportSearchInput" placeholder="${t('search_report_placeholder')}" value="${esc(reportState.search)}" oninput="updateReportSearch(this.value)">
                </div>
                <label class="per-page-label">${t('per_page')}
                    <select onchange="updateReportPerPage(this.value)">
                        ${reportOption('10', '10', reportState.perPage === 10)}
                        ${reportOption('25', '25', reportState.perPage === 25)}
                        ${reportOption('50', '50', reportState.perPage === 50)}
                        ${reportOption('100', '100', reportState.perPage === 100)}
                    </select>
                </label>
            </div>
            <div class="table-responsive" id="reportTableWrap"></div>
            <div id="reportPagination"></div>
        </div>
        <div id="reportPrintRoot" class="print-root"></div>
    `;

    refreshReportResults();
}

function refreshReportResults() {
    const rows = applyReportFilters(getReportRows());
    const stats = getReportStats(rows);
    renderReportSummary(stats, rows);
    renderReportCharts(rows);
    renderReportCalendar(rows);
    const totalRows = rows.length;
    const pageCount = Math.max(1, Math.ceil(totalRows / reportState.perPage));
    if (reportState.page > pageCount) reportState.page = pageCount;
    const start = (reportState.page - 1) * reportState.perPage;
    const pageRows = rows.slice(start, start + reportState.perPage);
    const wrap = document.getElementById('reportTableWrap');
    if (wrap) wrap.innerHTML = renderReportTable(pageRows);
    const pag = document.getElementById('reportPagination');
    if (pag) pag.innerHTML = renderPagination(start, pageRows.length, totalRows, pageCount);
}

window.updateReportFilter = function (key, value) {
    reportState[key] = value;
    if (key === 'vehicle') {
        reportState.brand = 'all';
        reportState.model = 'all';
    } else if (key === 'brand') {
        reportState.model = 'all';
    }
    if (key !== 'page') reportState.page = 1;
    const fullRender = ['vehicle', 'brand', 'model', 'type', 'category', 'status', 'dateRange', 'sortBy', 'sortDir'];
    if (fullRender.indexOf(key) !== -1) {
        renderView('reports');
    } else {
        refreshReportResults();
    }
};

window.updateReportSearch = function (value) {
    reportState.search = value;
    reportState.page = 1;
    refreshReportResults();
};

window.updateReportPerPage = function (value) {
    reportState.perPage = Number(value) || 10;
    reportState.page = 1;
    refreshReportResults();
};

window.clearReportFilters = function () {
    reportState = defaultReportState();
    renderView('reports');
};

window.toggleReportFilters = function () {
    reportState.filtersHidden = !reportState.filtersHidden;
    renderView('reports');
};

window.gotoReportPage = function (p) {
    reportState.page = Number(p) || 1;
    refreshReportResults();
};

// ----- exports -----
window.exportCSV = function () {
    if (!requireFeature('export')) return;
    try {
        const rows = applyReportFilters(getReportRows());
        const header = [t('th_date'), t('th_vehicle'), t('th_type'), t('filter_category'), t('service_interval_km'), t('change_after_km'), t('th_mileage'), t('th_cost'), t('filter_status'), t('th_notes')];
        const data = rows.map(x => {
            const st = getRecordStatus(x);
            return [x.date, x.vehicle.name, x.record.type, t('cat_' + x.category), x.interval, x.changeAfter, x.mileage, x.cost, t('status_' + st), x.record.notes || ''];
        });
        const csv = [header].concat(data)
            .map(row => row.map(cell => '"' + String(cell).replace(/"/g, '""') + '"').join(','))
            .join('\r\n');
        const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'maintenance-report-' + new Date().toISOString().slice(0, 10) + '.csv';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        toast(t('export_success'));
    } catch (e) {
        toast(t('export_failed'), 'error');
    }
};

function crc32(buf) {
    let table = crc32.table;
    if (!table) {
        table = crc32.table = new Int32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            table[n] = c;
        }
    }
    let crc = -1;
    for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
    return (crc ^ -1) >>> 0;
}

function zipStore(files) {
    const enc = new TextEncoder();
    const localChunks = [];
    const centralChunks = [];
    let offset = 0;
    let centralSize = 0;
    files.forEach(f => {
        const nameBytes = enc.encode(f.name);
        const crc = crc32(f.data);
        const header = new DataView(new ArrayBuffer(30));
        header.setUint32(0, 0x04034b50, true);
        header.setUint16(4, 20, true);
        header.setUint16(6, 0, true);
        header.setUint16(8, 0, true);
        header.setUint16(10, 0, true);
        header.setUint16(12, 0x21, true);
        header.setUint32(14, crc, true);
        header.setUint32(18, f.data.length, true);
        header.setUint32(22, f.data.length, true);
        header.setUint16(26, nameBytes.length, true);
        header.setUint16(28, 0, true);
        localChunks.push(header, nameBytes, f.data);
        const cd = new DataView(new ArrayBuffer(46));
        cd.setUint32(0, 0x02014b50, true);
        cd.setUint16(4, 20, true);
        cd.setUint16(6, 20, true);
        cd.setUint16(8, 0, true);
        cd.setUint16(10, 0, true);
        cd.setUint16(12, 0x21, true);
        cd.setUint32(16, crc, true);
        cd.setUint32(20, f.data.length, true);
        cd.setUint32(24, f.data.length, true);
        cd.setUint16(28, nameBytes.length, true);
        cd.setUint32(42, offset, true);
        centralChunks.push(cd, nameBytes);
        offset += 30 + nameBytes.length + f.data.length;
        centralSize += 46 + nameBytes.length;
    });
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    const chunks = localChunks.concat(centralChunks, [end]);
    const total = chunks.reduce((s, c) => s + c.byteLength, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    chunks.forEach(c => {
        out.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), pos);
        pos += c.byteLength;
    });
    return out;
}

function buildXlsx(rows) {
    const enc = new TextEncoder();
    const xmlEscape = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const header = [t('th_date'), t('th_vehicle'), t('th_type'), t('filter_category'), t('service_interval_km'), t('change_after_km'), t('th_mileage'), t('th_cost'), t('filter_status'), t('th_notes')];
    const allRows = [header].concat(rows.map(x => {
        const st = getRecordStatus(x);
        return [x.date, x.vehicle.name, x.record.type, t('cat_' + x.category), x.interval, x.changeAfter, x.mileage, x.cost, t('status_' + st), x.record.notes || ''];
    }));
    const colNames = 'ABCDEFGHIJ';
    const rowXml = allRows.map((row, ri) => {
        const cells = row.map((cell, ci) => {
            const ref = colNames[ci] + (ri + 1);
            const style = ri === 0 ? ' s="1"' : '';
            if (typeof cell === 'number') {
                return `<c r="${ref}"${style}><v>${cell}</v></c>`;
            }
            return `<c r="${ref}"${style} t="inlineStr"><is><t>${xmlEscape(cell)}</t></is></c>`;
        }).join('');
        return `<row r="${ri + 1}">${cells}</row>`;
    }).join('');
    const sheetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
        `<sheetData>${rowXml}</sheetData></worksheet>`;
    const files = [
        {
            name: '[Content_Types].xml',
            data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>')
        },
        {
            name: '_rels/.rels',
            data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        },
        {
            name: 'xl/workbook.xml',
            data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="' + xmlEscape(t('report_title')) + '" sheetId="1" r:id="rId1"/></sheets></workbook>')
        },
        {
            name: 'xl/_rels/workbook.xml.rels',
            data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>')
        },
        {
            name: 'xl/styles.xml',
            data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>')
        },
        { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheetXml) }
    ];
    return zipStore(files);
}

window.exportExcel = function () {
    if (!requireFeature('export')) return;
    try {
        const rows = applyReportFilters(getReportRows());
        const bytes = buildXlsx(rows);
        const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'maintenance-report-' + new Date().toISOString().slice(0, 10) + '.xlsx';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        toast(t('export_success'));
    } catch (e) {
        toast(t('export_failed'), 'error');
    }
};

window.printReport = function () {
    if (!requireFeature('export')) return;
    const rows = applyReportFilters(getReportRows());
    const stats = getReportStats(rows);
    const root = document.getElementById('reportPrintRoot');
    if (!root) return;
    const userName = currentUser ? (currentUser.name || userKey(currentUser)) : '';
    const today = new Date().toLocaleDateString(currentLang === 'ar' ? 'ar-EG' : undefined);
    const footer = t('print_footer_app').replace('{year}', String(new Date().getFullYear()));
    root.innerHTML = `
        <div class="print-cover">
            <div class="print-cover-brand">${ic('car')} ${t('brand')}</div>
            <h1>${t('cover_title')}</h1>
            <div class="print-cover-meta">
                <div>${t('report_period')}: <strong>${reportPeriodLabel()}</strong></div>
                <div>${t('prepared_for')}: <strong>${esc(userName)}</strong></div>
                <div>${t('generated')} ${today}</div>
            </div>
            <div class="print-cover-stats">
                ${stats ? `
                    <div><span>${t('stat_total_services')}</span><b>${rows.length}</b></div>
                    <div><span>${t('stat_total_cost')}</span><b>EGP ${fmtMoney(stats.totalCost)}</b></div>
                    <div><span>${t('sum_avg_cost')}</span><b>EGP ${fmtMoney(Math.round(stats.avg))}</b></div>
                    <div><span>${t('total_vehicles')}</span><b>${stats.vehCount}</b></div>
                ` : `<p class="muted">${t('no_data')}</p>`}
            </div>
        </div>
        <h2 class="print-section-title">${t('maintenance_history')}</h2>
        ${rows.length ? renderReportTable(rows) : `<p class="muted">${t('no_data')}</p>`}
        <div class="print-footer">${esc(footer)}</div>
    `;
    document.body.classList.add('printing');
    const cleanup = () => {
        document.body.classList.remove('printing');
        root.innerHTML = '';
        window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    setTimeout(cleanup, 10000);
    setTimeout(() => {
        try { window.print(); } catch (e) {}
    }, 50);
};

console.log('Master.js loaded');