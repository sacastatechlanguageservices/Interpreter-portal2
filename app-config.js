window.APP_CONFIG = window.APP_CONFIG || {};

window.APP_CONFIG.API_BASE_URL = String(
    window.APP_CONFIG.API_BASE_URL ||
    document.querySelector('meta[name="api-base-url"]')?.content ||
    window.location.origin
).replace(/\/+$/, '');

window.APP_CONFIG.DEFAULT_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
];

function apiUrl(path = '') {
    const cleanPath = String(path || '').startsWith('/')
        ? String(path)
        : `/${String(path)}`;
    return `${window.APP_CONFIG.API_BASE_URL}${cleanPath}`;
}

window.apiUrl = apiUrl;
window.getRtcConfig = async function getRtcConfig() {
    const response = await fetch(apiUrl('/api/webrtc-config'), {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store'
    });

    const data = await response.json().catch(() => null);

    if (!response.ok || !Array.isArray(data?.iceServers)) {
        throw new Error(data?.message || 'Failed to load WebRTC config.');
    }

    return {
        iceServers: data.iceServers,
        iceCandidatePoolSize: Number(data.iceCandidatePoolSize || 10),
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require'
    };
};